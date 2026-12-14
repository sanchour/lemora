import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router/dom';

// Self-hosted fonts (work offline). Each file only downloads when its characters are used.
import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource-variable/inter';
import '@fontsource-variable/literata';
import '@fontsource-variable/lora';
import '@fontsource-variable/newsreader';
import '@fontsource-variable/merriweather';
import '@fontsource-variable/noto-serif';
import '@fontsource-variable/comfortaa';
import '@fontsource/atkinson-hyperlegible/400.css';
import '@fontsource/atkinson-hyperlegible/700.css';
import '@fontsource-variable/lexend';
import './styles/index.css';

import { reloadForUpdate, settleReload } from './app/AppError';
import { router } from './app/router';
import { installPaletteStyles } from './design/palettes';
import { PRODUCT } from './product';
import { startSuiteSync } from './suite/bridge';

// The chosen theme's colours before the first render (index.html already set data-palette).
installPaletteStyles();

// After an update, a part of the old version the open page asks for may be gone: reload once into the new one.
window.addEventListener('vite:preloadError', (e) => {
  if (reloadForUpdate()) e.preventDefault();
});
settleReload();

// Inside doma. (the suite's Mac home) the app and doma. keep each other up to date; anywhere else this does nothing.
startSuiteSync({ app: PRODUCT.id, appVersion: __APP_VERSION__ });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
