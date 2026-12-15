
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './App.css';

// Service worker: makes the site installable and receives manager alerts.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}sw.js`)
    .catch(() => {});
}

// Pages stay open for days (front desk, home-screen app). When someone comes
// back to one, load the latest version if the site has been updated.
async function reloadIfUpdated() {
  if (document.visibilityState !== 'visible') return;

  const current = document
    .querySelector('script[type="module"][src*="/assets/"]')
    ?.getAttribute('src');
  if (!current) return; // dev server

  try {
    const response = await fetch(
      `${import.meta.env.BASE_URL}?check=${Date.now()}`,
      { cache: 'no-store' }
    );
    if (!response.ok) return;

    const latest = (await response.text()).match(
      /src="([^"]*\/assets\/[^"]+\.js)"/
    )?.[1];

    // Don't interrupt someone who is typing or answering a popup.
    const inUse =
      document.querySelector('.modal-backdrop') ||
      [...document.querySelectorAll('input[type="text"], input[type="search"]')]
        .some((input) => input.value);

    if (latest && latest !== current && !inUse) window.location.reload();
  } catch {
    // Offline — try again next time.
  }
}

document.addEventListener('visibilitychange', reloadIfUpdated);
setInterval(reloadIfUpdated, 5 * 60 * 1000);

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
