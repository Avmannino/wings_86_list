/**
 * Manager alerts (Web Push).
 *
 * The manager opens the site on their iPhone, taps Share → Add to Home Screen,
 * opens it from the home screen, and turns on "Alerts". This saves the
 * phone's push subscription in Firestore; the GitHub Actions job in /alerts
 * sends a weekly summary of Low / Out items every Monday at 8 AM Eastern.
 */
import { deleteDoc, doc, serverTimestamp, setDoc } from 'firebase/firestore';

import { db, firebaseConfigured } from './firebase';

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY;
const SUBSCRIPTIONS = 'wings86PushSubscriptions';
const ICON = `${import.meta.env.BASE_URL}icons/icon-192.png`;

export const alertsConfigured = firebaseConfigured && Boolean(VAPID_PUBLIC_KEY);

export function isStandalone() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

function isIos() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

// Only offer alerts in the installed phone app (or with ?alerts in the URL
// for testing), so front-desk computers never see the option.
export function shouldOfferAlerts() {
  return (
    alertsConfigured &&
    (isStandalone() || new URLSearchParams(location.search).has('alerts'))
  );
}

function pushSupported() {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/** 'on' | 'off' | 'denied' | 'needs-install' | 'unsupported' */
export async function getAlertState() {
  if (!pushSupported()) {
    return isIos() && !isStandalone() ? 'needs-install' : 'unsupported';
  }

  if (Notification.permission === 'denied') return 'denied';

  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();

  return subscription ? 'on' : 'off';
}

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

// Stable, unguessable document ID for a device: SHA-256 of its endpoint.
async function subscriptionId(endpoint) {
  const bytes = new TextEncoder().encode(endpoint);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function enableAlerts() {
  // Must be the first await so iOS treats it as part of the tap.
  const permission = await Notification.requestPermission();

  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'Notifications are blocked. Turn them on in Settings → Notifications → 86 List.'
        : 'Notifications were not allowed.'
    );
  }

  const registration = await navigator.serviceWorker.ready;

  const subscription =
    (await registration.pushManager.getSubscription()) ||
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    }));

  const id = await subscriptionId(subscription.endpoint);

  await setDoc(doc(db, SUBSCRIPTIONS, id), {
    subscription: JSON.parse(JSON.stringify(subscription)),
    createdAt: serverTimestamp(),
  });

  // Confirm on the spot that notifications show up on this device.
  await registration.showNotification('86 List alerts are on', {
    body: 'You’ll get a summary of low and out items every Monday at 8 AM.',
    icon: ICON,
    tag: 'wings-86-welcome',
  });
}

export async function disableAlerts() {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();

  if (!subscription) return;

  const id = await subscriptionId(subscription.endpoint);

  await subscription.unsubscribe();

  try {
    await deleteDoc(doc(db, SUBSCRIPTIONS, id));
  } catch {
    // The server also removes dead subscriptions on its own.
  }
}
