import './components/attachments/attachments.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.tsx';
import ErrorBoundary from './components/ErrorBoundary.tsx';
import './index.css';
import './ui.css';
import { initI18n } from './i18n.ts';
import './plugins/index.ts'; // register bundled plugins' UI slots before first paint

const rootElement = document.getElementById('root');

if (rootElement === null) {
  throw new Error('Unable to mount Inboxora: missing #root element.');
}

// Render only once the saved language is loaded, so a non-English user never
// sees an English flash. English is bundled, so a failed catalog load still
// leaves a working fallback.
void initI18n()
  .catch((error: unknown) => {
    console.error('Failed to initialize translations', error);
  })
  .then(() => {
    ReactDOM.createRoot(rootElement).render(
      <React.StrictMode>
        <ErrorBoundary>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </ErrorBoundary>
      </React.StrictMode>
    );
  });
