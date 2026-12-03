import { useEffect, useRef } from 'react';
import type { RunOutcome } from '../shared/api';
import { useGameApi } from './hooks/useGameApi';
import type { FinishedRun } from './hooks/useGameApi';
import { useUnity } from './hooks/useUnity';

const OUTCOME_LABEL: Record<RunOutcome, string> = {
  'enemy-dead': 'Boss Defeated!',
  'player-dead': 'Health Depleted',
  'turn-limit': 'Turn Limit Reached',
};

const Stat = ({ label, value }: { label: string; value: string | number }) => (
  <div className="rounded-lg bg-gray-900/80 px-3 py-2">
    <p className="text-xs uppercase tracking-wide text-gray-400">{label}</p>
    <p className="text-lg font-mono text-orange-300">{value}</p>
  </div>
);

const RunResults = ({ finished }: { finished: FinishedRun }) => {
  const result = finished.result;

  return (
    <div className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-5 bg-gray-950/95 p-6 text-white">
      <h2 className="text-3xl font-bold text-orange-400">{OUTCOME_LABEL[finished.outcome]}</h2>

      <div className="grid w-full max-w-sm grid-cols-2 gap-3">
        <Stat label="Damage" value={Math.round(finished.damage)} />
        <Stat label="Shield damage" value={Math.round(finished.shieldDamage)} />
        {result && <Stat label="Best this hour" value={Math.round(result.bestDamage)} />}
        {result && <Stat label="Streak" value={result.streak} />}
        {result && <Stat label="Lifetime damage" value={Math.round(result.totalDamage)} />}
        {result && <Stat label="Boss HP" value={Math.round(result.currentHp)} />}
      </div>

      {!result && (
        <p className="max-w-sm text-center text-xs text-red-400">
          Your score could not be confirmed, so this run may not have been recorded.
        </p>
      )}

      <button
        className="rounded-full bg-orange-600 px-8 py-3 text-lg font-bold text-white transition-colors hover:bg-orange-700"
        onClick={() => window.location.reload()}
      >
        Play again
      </button>
      <p className="text-xs text-gray-400">Close the Reddit player to return to the post.</p>
    </div>
  );
};

export const GameScreen = () => {
  const { canvasRef, instanceRef, progress, error: unityError, sendMessage } = useUnity();
  const { state } = useGameApi(sendMessage);
  const quitRef = useRef(false);

  // exitRequested closes the game view: unload the Unity player once the host
  // has the finished run data, then render the results in its place.
  useEffect(() => {
    if (!state.finished || quitRef.current) return;
    quitRef.current = true;
    const instance = instanceRef.current;
    if (instance) {
      void instance.Quit().catch(() => undefined);
    }
  }, [state.finished, instanceRef]);

  // Unity reports 0..1; clamp so a stray out-of-range value cannot overflow the bar.
  const progressPct = Math.min(100, Math.max(0, progress * 100));
  const loading = progressPct < 100;
  const error = unityError ?? state.error;

  return (
    <div className="relative w-full h-full">
      <canvas
        ref={canvasRef}
        id="unity-canvas"
        tabIndex={-1}
        className={`block w-full h-full ${state.finished ? 'hidden' : ''}`}
      />
      {state.toast && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-50 bg-orange-600 text-white px-6 py-3 rounded-xl shadow-lg text-sm font-medium max-w-md text-center animate-pulse pointer-events-none">
          {state.toast}
        </div>
      )}
      {loading && !error && !state.finished && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black text-white">
          <p>Loading Slotter Mage…</p>
          <div className="w-1/2 max-w-xs h-2 bg-gray-700 rounded">
            <div
              className="h-full bg-orange-500 rounded transition-[width]"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}
      {error && !state.finished && (
        <div className="absolute inset-0 flex items-center justify-center bg-black text-red-400 p-4 text-center whitespace-pre-wrap">
          {error}
        </div>
      )}
      {state.finished && <RunResults finished={state.finished} />}
    </div>
  );
};
