import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/inter/400.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/montserrat/700.css';
import '@fontsource/montserrat/800.css';
import '@lugsy/design/tokens.css';
import '@lugsy/design/base.css';
import { initTheme } from '@lugsy/design/theme';
import './styles.css';
import { App } from './App';

// Before the first render: dark mode follows the phone unless the technician picks one.
initTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Keeps the app opening without signal. Only over https (or localhost), where browsers allow it.
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost') && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined);
  });
}
