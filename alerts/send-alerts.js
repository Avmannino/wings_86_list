/**
 * Manager alerts for the Wings 86 List.
 *
 * Run every 5 minutes by GitHub Actions (.github/workflows/manager-alerts.yml).
 * Finds items newly marked Low or Out since the last run (including items
 * added under Misc.) and sends ONE summary push notification to every device
 * that turned alerts on (the manager's iPhone).
 *
 * Environment (GitHub repo secrets):
 *   FIREBASE_SERVICE_ACCOUNT  – service account key JSON from Firebase
 *   VAPID_PUBLIC_KEY          – Web Push public key
 *   VAPID_PRIVATE_KEY         – Web Push private key
 *   VAPID_SUBJECT             – contact URL for the push services
 */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { sendNotification, setVapidDetails } from 'web-push';

const SITE_URL = 'https://avmannino.github.io/wings_86_list/';

// Which statuses trigger an alert. Remove 'low' to only hear about Out.
const ALERT_STATUSES = ['out', 'low'];

// Names listed per line before "+N more".
const MAX_NAMES = 5;

const STATUSES = 'wings86Statuses';
const CUSTOM_ITEMS = 'wings86CustomItems';
const SUBSCRIPTIONS = 'wings86PushSubscriptions';
const META = 'wings86Meta/alerts';

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name}. Add it under GitHub → Settings → Secrets and variables → Actions.`);
  }
  return value;
}

initializeApp({
  credential: cert(JSON.parse(requireEnv('FIREBASE_SERVICE_ACCOUNT'))),
});

const db = getFirestore();

// "gatorade-blue" → "Gatorade Blue" for older docs saved without a label.
function prettify(id) {
  return id.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function listLine(icon, label, names) {
  if (names.length === 0) return null;
  const shown = names.slice(0, MAX_NAMES).join(', ');
  const extra = names.length > MAX_NAMES ? ` +${names.length - MAX_NAMES} more` : '';
  return `${icon} ${label}: ${shown}${extra}`;
}

async function sendToAllDevices(payload) {
  setVapidDetails(
    process.env.VAPID_SUBJECT || SITE_URL,
    requireEnv('VAPID_PUBLIC_KEY'),
    requireEnv('VAPID_PRIVATE_KEY')
  );

  const subs = await db.collection(SUBSCRIPTIONS).get();

  if (subs.empty) {
    console.log('Items changed, but no device has alerts turned on.');
    return;
  }

  let sent = 0;

  await Promise.all(
    subs.docs.map(async (doc) => {
      try {
        await sendNotification(doc.get('subscription'), payload, {
          TTL: 6 * 60 * 60, // keep trying for 6 hours if the phone is offline
          urgency: 'normal',
        });
        sent++;
      } catch (error) {
        // 404 / 410: the device turned alerts off or the app was removed.
        if (error.statusCode === 404 || error.statusCode === 410) {
          await doc.ref.delete();
          console.log('Removed an expired alert subscription.');
        } else {
          console.error('Push failed:', error.statusCode, error.body || error.message);
        }
      }
    })
  );

  console.log(`Sent to ${sent} of ${subs.size} device(s).`);
}

async function main() {
  const metaRef = db.doc(META);
  const meta = await metaRef.get();
  const now = Timestamp.now();

  // First run: start watching from now instead of alerting on old marks.
  if (!meta.exists) {
    await metaRef.set({ lastCheckedAt: now });
    console.log('First run: watching for changes from now on.');
    return;
  }

  // Covers everything since the last successful run, so a late or
  // skipped GitHub schedule never loses changes.
  const since = meta.get('lastCheckedAt');
  const inWindow = (ref, field) =>
    ref.where(field, '>', since).where(field, '<=', now).get();

  const [statusSnap, customCreated, customUpdated] = await Promise.all([
    inWindow(db.collection(STATUSES), 'updatedAt'),
    inWindow(db.collection(CUSTOM_ITEMS), 'createdAt'),
    inWindow(db.collection(CUSTOM_ITEMS), 'updatedAt'),
  ]);

  // id → { label, status }, newest data wins.
  const changed = new Map();

  statusSnap.forEach((doc) => {
    changed.set(doc.id, {
      label: doc.get('label') || prettify(doc.id),
      status: doc.get('status'),
    });
  });

  [...customCreated.docs, ...customUpdated.docs].forEach((doc) => {
    changed.set(`custom:${doc.id}`, {
      label: doc.get('label'),
      status: doc.get('status'),
    });
  });

  const items = [...changed.values()].filter(
    (item) => item.label && ALERT_STATUSES.includes(item.status)
  );

  if (items.length === 0) {
    console.log('No new Low / Out items.');
  } else {
    const out = items.filter((i) => i.status === 'out').map((i) => i.label);
    const low = items.filter((i) => i.status === 'low').map((i) => i.label);

    const payload = JSON.stringify({
      title: `${items.length} ${items.length === 1 ? 'item needs' : 'items need'} ordering`,
      body: [listLine('🚫', 'Out', out), listLine('⚠️', 'Low', low)]
        .filter(Boolean)
        .join('\n'),
      url: SITE_URL,
      tag: 'wings-86-digest',
    });

    console.log(`${items.length} new item(s): ${out.length} out, ${low.length} low.`);
    await sendToAllDevices(payload);
  }

  await metaRef.set({ lastCheckedAt: now }, { merge: true });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
