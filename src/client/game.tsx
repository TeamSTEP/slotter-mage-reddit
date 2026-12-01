import './index.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { useUnity } from './hooks/useUnity';

export const App = () => {
  const { canvasRef, progress, error } = useUnity();
  const loading = progress < 1;

  return (
    <div className="relative w-full h-full">
      <canvas
        ref={canvasRef}
        id="unity-canvas"
        tabIndex={-1}
        className="block w-full h-full"
      />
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
  </StrictMode>
);
