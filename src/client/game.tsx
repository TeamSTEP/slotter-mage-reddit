import './index.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { useGameApi } from './hooks/useGameApi';
import { useUnity } from './hooks/useUnity';

const App = () => {
  const { canvasRef, progress, error: unityError, sendMessage } = useUnity();
  const { state } = useGameApi(sendMessage);
  const loading = progress < 1;
  const error = unityError ?? state.error;

  return (
    <div className="relative w-full h-full">
      <canvas
        ref={canvasRef}
        id="unity-canvas"
        tabIndex={-1}
        className="block w-full h-full"
      />
      {state.toast && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-50 bg-orange-600 text-white px-6 py-3 rounded-xl shadow-lg text-sm font-medium max-w-md text-center animate-pulse pointer-events-none">
          {state.toast}
        </div>
      )}
      {loading && !error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black text-white">
          <p>Loading Slotter Mage…</p>
          <div className="w-1/2 max-w-xs h-2 bg-gray-700 rounded">
            <div
              className="h-full bg-orange-500 rounded transition-[width]"
              style={{ width: `${progress * 100}%` }}
            />
          </div>
        </div>
      )}
      {error && (
        <div className="absolute inset-0 flex items-center justify-center bg-black text-red-400 p-4 text-center whitespace-pre-wrap">
          {error}
        </div>
      )}
    </div>
  );
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
