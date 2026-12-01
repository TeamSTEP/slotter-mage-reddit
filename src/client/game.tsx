import './index.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { GameScreen } from './GameScreen';

const container = document.getElementById('root');

if (!container) {
  throw new Error('game.tsx: #root element not found in game.html');
}

createRoot(container).render(
  <StrictMode>
    <GameScreen />
  </StrictMode>,
);
