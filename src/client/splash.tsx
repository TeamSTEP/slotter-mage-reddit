import './index.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SplashScreen } from './SplashScreen';

const container = document.getElementById('root');

if (!container) {
  throw new Error('splash.tsx: #root element not found in splash.html');
}

createRoot(container).render(
  <StrictMode>
    <SplashScreen />
  </StrictMode>,
);
