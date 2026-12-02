import { useEffect, useState } from 'react';
import { context, requestExpandedMode } from '@devvit/web/client';
import type { InitResponse } from '../shared/api';

type SplashState =
  | { status: 'loading' }
  | { status: 'ready'; init: InitResponse }
  | { status: 'error'; message: string };

function formatCountdown(ms: number): string {
  if (ms <= 0) return 'applying…';
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

const Bar = ({ label, current, max }: { label: string; current: number; max: number }) => {
  const pct = max > 0 ? Math.max(0, Math.min(100, (current / max) * 100)) : 0;
  return (
    <div className="w-full space-y-1">
      <div className="flex justify-between text-xs text-gray-400">
        <span>{label}</span>
        <span>
          {Math.round(current)} / {Math.round(max)}
        </span>
      </div>
      <div className="w-full h-2 bg-gray-700 rounded-full overflow-hidden">
        <div className="h-full bg-red-500 rounded-full transition-all" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
};

export const SplashScreen = () => {
  const [state, setState] = useState<SplashState>({ status: 'loading' });
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch('/api/init');
        if (!res.ok) {
          throw new Error(`Failed to load (${res.status})`);
        }
        const init = (await res.json()) as InitResponse;
        if (!cancelled) setState({ status: 'ready', init });
      } catch (err) {
        // Keep a board that already loaded; only surface a first-load failure.
        if (!cancelled) {
          setState((prev) =>
            prev.status === 'ready'
              ? prev
              : {
                  status: 'error',
                  message: err instanceof Error ? err.message : 'Failed to load',
                },
          );
        }
      }
    };

    void load();
    // The board shows the current, still-open damage window, so it has to be
    // re-read while the inline post is visible; hidden instances cost nothing.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 30_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Tick once a second to keep the damage-application countdown live.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const init = state.status === 'ready' ? state.init : null;
  const remainingMs = init ? new Date(init.nextApplyAt).getTime() - now : 0;

  return (
    <div className="flex relative flex-col justify-center items-center min-h-screen gap-4 bg-gray-950 text-white p-4">
      <h1 className="text-3xl font-bold text-orange-400">Slotter Mage</h1>

      {state.status === 'error' && (
        <p className="text-sm text-red-400 text-center max-w-xs">{state.message}</p>
      )}

      {init && (
        <div className="w-full max-w-xs space-y-3 text-center">
          {init.raid.seeded ? (
            <>
              <p className="text-lg font-mono text-red-400">{init.raid.bossId || 'Raid Boss'}</p>
              <Bar label="HP" current={init.raid.currentHp} max={init.raid.initialHp} />
              <Bar label="Shield" current={init.raid.currentShield} max={init.raid.initialShield} />
            </>
          ) : (
            <p className="text-sm text-gray-400">A new raid boss awaits the first challenger!</p>
          )}

          <p className="text-xs text-gray-400">
            Damage applies in:{' '}
            <span className="text-orange-300 font-mono">{formatCountdown(remainingMs)}</span>
          </p>

          {init.player && (
            <p className="text-xs text-gray-500">
              Hey {context.username ?? 'mage'}! Streak: {init.player.streak}
            </p>
          )}

          <div className="pt-2 border-t border-gray-700 text-left space-y-2">
            <p className="text-xs text-gray-400">
              <span className="text-white font-semibold">{init.damageBoard.participants}</span>{' '}
              mage{init.damageBoard.participants === 1 ? '' : 's'} dealt damage this hour
            </p>

            {init.damageBoard.top5.length > 0 && (
              <ol className="space-y-1">
                {init.damageBoard.top5.map((entry, i) => (
                  <li key={entry.username} className="flex justify-between text-xs">
                    <span className="text-gray-300">
                      {i + 1}. u/{entry.username}
                    </span>
                    <span className="text-orange-300 font-mono">{Math.round(entry.damage)} dmg</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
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
