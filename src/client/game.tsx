import './index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { useGameApi } from './hooks/useGameApi';

const HPBar = ({ current, max }: { current: number; max: number }) => {
  const pct = max > 0 ? (current / max) * 100 : 0;
  return (
    <div className="w-full h-4 bg-gray-700 rounded-full overflow-hidden">
      <div
        className="h-full bg-red-500 rounded-full transition-all duration-500"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
};

const Game = () => {
  const { state, startRun, mockSpin, mockFinish, backToIdle } = useGameApi();
  const { phase, init, run, checkIn, finish, toast, error } = state;

  return (
    <div className="min-h-screen bg-gray-950 text-white p-4 flex flex-col items-center gap-4">
      {toast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 bg-orange-600 text-white px-6 py-3 rounded-xl shadow-lg text-sm font-medium max-w-md text-center animate-pulse">
          {toast}
        </div>
      )}

      <h1 className="text-2xl font-bold mt-4">Slotter Mage</h1>

      {error && (
        <div className="bg-red-900 text-red-200 px-4 py-2 rounded text-sm">{error}</div>
      )}

      {init && (
        <div className="w-full max-w-md bg-gray-900 rounded-xl p-4 space-y-3">
          <div className="flex justify-between items-center">
            <span className="text-gray-400 text-sm">Boss</span>
            <span className="font-mono text-orange-400">{init.raid.bossId}</span>
          </div>
          <HPBar current={init.raid.currentHp} max={init.raid.maxHp} />
          <div className="flex justify-between text-xs text-gray-400">
            <span>
              {init.raid.currentHp} / {init.raid.maxHp} HP
            </span>
            <span>{init.raid.status}</span>
          </div>
          {init.player && (
            <div className="flex gap-4 text-xs text-gray-400">
              <span>Streak: {init.player.streak}</span>
              <span>Total damage: {init.player.totalDamage}</span>
            </div>
          )}
        </div>
      )}

      {phase === 'loading' && <p className="text-gray-400">Loading…</p>}

      {phase === 'idle' && (
        <button
          onClick={() => void startRun()}
          className="bg-orange-600 hover:bg-orange-700 px-8 py-3 rounded-full font-bold text-lg transition-colors"
        >
          Start Run
        </button>
      )}

      {phase === 'in-run' && run && (
        <div className="w-full max-w-md bg-gray-900 rounded-xl p-4 space-y-3">
          <div className="text-sm text-gray-400">
            <p>Run: <span className="font-mono text-gray-300">{run.runId.slice(0, 20)}…</span></p>
            <p>Seed: <span className="font-mono text-gray-300">{run.seed}</span></p>
            <p>Loadout: <span className="font-mono text-gray-300">{run.loadoutSymbolIds.join(', ')}</span></p>
          </div>
          {checkIn && (
            <div className="text-green-400 text-sm">
              Checked in! Streak: {checkIn.streak}
              {checkIn.unlockedSymbolId && ` | Unlocked: ${checkIn.unlockedSymbolId}`}
            </div>
          )}
          <div className="flex gap-2 flex-wrap">
            {!checkIn && (
              <button
                onClick={() => void mockSpin()}
                className="bg-blue-600 hover:bg-blue-700 px-4 py-2 rounded font-medium transition-colors"
              >
                Mock: First Spin
              </button>
            )}
            <button
              onClick={() => void mockFinish(150, 'win')}
              className="bg-green-600 hover:bg-green-700 px-4 py-2 rounded font-medium transition-colors"
            >
              Mock: 150 dmg Win
            </button>
            <button
              onClick={() => void mockFinish(500, 'win')}
              className="bg-red-600 hover:bg-red-700 px-4 py-2 rounded font-medium transition-colors"
            >
              Mock: 500 dmg Win
            </button>
            <button
              onClick={() => void mockFinish(50, 'loss')}
              className="bg-gray-600 hover:bg-gray-700 px-4 py-2 rounded font-medium transition-colors"
            >
              Mock: 50 dmg Loss
            </button>
          </div>
        </div>
      )}

      {phase === 'run-finished' && finish && (
        <div className="w-full max-w-md bg-gray-900 rounded-xl p-4 space-y-3">
          <h2 className="text-lg font-bold">Run Complete</h2>
          <div className="text-sm space-y-1">
            <p>Status: <span className="text-orange-400">{finish.status}</span></p>
            <p>Damage counted: <span className="text-green-400">{finish.damageCounted}</span></p>
            <p>Shared HP: <span className="text-red-400">{finish.sharedHp}</span></p>
            {finish.killingBlow && <p className="text-yellow-400 font-bold">Killing blow!</p>}
          </div>
          <button
            onClick={backToIdle}
            className="bg-orange-600 hover:bg-orange-700 px-6 py-2 rounded-full font-medium transition-colors"
          >
            Back to Raid
          </button>
        </div>
      )}
    </div>
  );
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Game />
  </StrictMode>,
);
