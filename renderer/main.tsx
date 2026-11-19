import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { readFontSize } from './theme';
import './style.css';
import './pages.css';
import './panel.css';

for (const kind of ['ui', 'code'] as const) {
  document.documentElement.style.setProperty(`--${kind}-font-size`, `${readFontSize(kind)}px`);
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
