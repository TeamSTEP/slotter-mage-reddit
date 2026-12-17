import { useEffect, useState } from 'react';
import { context, navigateTo, requestExpandedMode } from '@devvit/web/client';
import type { DamageBoardEntry, InitResponse } from '../shared/api';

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

type MeterKind = 'health' | 'shield';

const METER_ASSETS: Record<MeterKind, { frame: string; fill: string; label: string }> = {
  health: {
    frame: '/ui/health-frame.png',
    fill: '/ui/health-fill.png',
    label: 'HP',
  },
  shield: {
    frame: '/ui/shield-frame.png',
    fill: '/ui/shield-fill.png',
    label: 'Shield',
  },
};

// Pixel-art meters match the Unity Meter prefab: fill sits behind the frame,
// clipped left-to-right by fillAmount, with value text over the bar groove.
const Bar = ({ kind, current, max }: { kind: MeterKind; current: number; max: number }) => {
  const pct = max > 0 ? Math.max(0, Math.min(100, (current / max) * 100)) : 0;
  const assets = METER_ASSETS[kind];
  const valueText = `${Math.round(current)}/${Math.round(max)}`;

  return (
    <div
      className="relative w-full select-none"
      style={{ aspectRatio: '564 / 104' }}
      role="meter"
      aria-label={assets.label}
      aria-valuenow={Math.round(current)}
      aria-valuemin={0}
      aria-valuemax={Math.round(max)}
    >
      <img
        src={assets.fill}
        alt=""
        aria-hidden="true"
        className="absolute inset-0 h-full w-full"
        style={{
          imageRendering: 'pixelated',
          clipPath: `inset(0 ${100 - pct}% 0 0)`,
        }}
      />
      <img
        src={assets.frame}
        alt=""
        aria-hidden="true"
        className="absolute inset-0 h-full w-full"
        style={{ imageRendering: 'pixelated' }}
      />
      <span
        className="pointer-events-none absolute inset-y-0 flex items-center justify-center text-[10px] leading-none text-white drop-shadow-[0_1px_0_rgba(0,0,0,0.85)] sm:text-xs"
        style={{ left: '17%', right: '3%' }}
      >
        {valueText}
      </span>
    </div>
  );
};

const Snoo = ({ url }: { url: string | null }) =>
  url ? (
    <img src={url} alt="" className="w-4 h-4 rounded-full object-cover inline-block" />
  ) : null;

const BoardRow = ({ entry, rank }: { entry: DamageBoardEntry; rank: number }) => (
  <li className="flex items-center justify-between gap-2 text-xs">
    <span className="text-gray-300 flex items-center gap-1">
      <Snoo url={entry.snoovatar} />
      {rank}. u/{entry.username}
    </span>
    <span className="text-orange-300 font-mono">
      {Math.round(entry.damage)} dmg · {entry.bestTurns}t · {Math.round(entry.score)} pts
    </span>
  </li>
);

function nextPostUrl(init: InitResponse): string | null {
  const { nextPostId, subredditName } = init.raid;
  const targetPostId = init.latestPostId ?? nextPostId;
  if (!targetPostId) return null;
  return `https://reddit.com/r/${subredditName}/comments/${targetPostId}`;
}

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
    // Refresh frequently so the board and pending damage stay near real-time.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 5_000);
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
  const defeated = init?.raid.status === 'defeated';
  const nextUrl = init ? nextPostUrl(init) : null;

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
              <Bar kind="health" current={init.raid.currentHp} max={init.raid.initialHp} />
              <Bar kind="shield" current={init.raid.currentShield} max={init.raid.initialShield} />
            </>
          ) : (
            <p className="text-sm text-gray-400">A new raid boss awaits the first challenger!</p>
          )}

          {defeated && init.raid.lastBlow && (
            <p className="text-sm text-red-400">
              Defeated by u/{init.raid.lastBlow.username}!
            </p>
          )}

          {!defeated && init.raid.pendingHp > 0 && (
            <p className="text-xs text-gray-400">
              <span className="text-orange-300 font-mono">
                {Math.round(init.raid.pendingHp)}
              </span>{' '}
              HP pending this window
            </p>
          )}

          {!defeated && (
            <p className="text-xs text-gray-400">
              Damage applies in:{' '}
              <span className="text-orange-300 font-mono">{formatCountdown(remainingMs)}</span>
            </p>
          )}

          {init.player && (
            <p className="text-xs text-gray-500">
              Hey {context.username ?? 'mage'}! Streak: {init.player.streak}
            </p>
          )}

          <div className="pt-2 border-t border-gray-700 text-left space-y-2">
            <p className="text-xs text-gray-400">
              <span className="text-white font-semibold">{init.damageBoard.participants}</span>{' '}
              mage{init.damageBoard.participants === 1 ? '' : 's'} dealt damage this raid
            </p>

            {init.damageBoard.top5.length > 0 && (
              <ol className="space-y-1">
                {init.damageBoard.top5.map((entry, i) => (
                  <BoardRow key={entry.username} entry={entry} rank={i + 1} />
                ))}
              </ol>
            )}
          </div>
        </div>
      )}

      {!defeated && (
        <button
          className="mt-4 bg-orange-600 hover:bg-orange-700 text-white font-bold py-3 px-8 rounded-full text-lg transition-colors"
          onClick={(e) => requestExpandedMode(e.nativeEvent, 'game')}
        >
          Play
        </button>
      )}

      {defeated && nextUrl && (
        <button
          className="mt-4 bg-orange-600 hover:bg-orange-700 text-white font-bold py-3 px-8 rounded-full text-lg transition-colors"
          onClick={() => navigateTo(nextUrl)}
        >
          Next raid →
        </button>
      )}
    </div>
  );
};
