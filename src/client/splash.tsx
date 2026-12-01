import './index.css';
import { useEffect, useState } from 'react';
import { context, requestExpandedMode } from '@devvit/web/client';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { InitResponse } from '../shared/api';

const Splash = () => {
  const [init, setInit] = useState<InitResponse | null>(null);

  useEffect(() => {
    void fetch('/api/init')
      .then((r) => r.json())
      .then((data: InitResponse) => setInit(data))
      .catch(() => {});
  }, []);

  const hpPct = init ? (init.raid.currentHp / init.raid.maxHp) * 100 : 100;

  return (
    <div className="flex relative flex-col justify-center items-center min-h-screen gap-4 bg-gray-950 text-white p-4">
      <h1 className="text-3xl font-bold text-orange-400">Slotter Mage</h1>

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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Splash />
  </StrictMode>,
);
