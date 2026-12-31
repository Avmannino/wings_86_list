/**
 * Weekly manager summary for the Wings 86 List.
 *
 * Every Monday at 8 AM Eastern, sends ONE push notification to every device
 * that turned alerts on (the manager's iPhone) listing everything currently
 * marked Low or Out, including items added under Misc.
 *
 * Run by GitHub Actions (.github/workflows/manager-alerts.yml). The workflow
 * checks hourly on Mondays; this script sends once per Monday after 8 AM ET,
 * so late GitHub runs and daylight-saving changes never cause misses or
 * duplicates. A manual "Run workflow" sends the current summary immediately.
 *
 * Environment (GitHub repo secrets):
 *   FIREBASE_SERVICE_ACCOUNT  – service account key JSON from Firebase
 *   VAPID_PUBLIC_KEY          – Web Push public key
 *   VAPID_PRIVATE_KEY         – Web Push private key
 *   VAPID_SUBJECT             – contact URL for the push services
 *   FORCE_SEND                – "true" to send now regardless of day/time
 */
import { cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { sendNotification, setVapidDetails } from 'web-push';

import {
  LIST_ITEMS_COLLECTION,
  buildInventory,
  leafItems,
} from '../src/data/listItems.js';

const SITE_URL = 'https://avmannino.github.io/wings_86_list/';

// When the weekly summary goes out.
const TIME_ZONE = 'America/New_York';
const SEND_WEEKDAY = 'Monday';
const SEND_HOUR = 8; // 8 AM local time

// Names listed per line before "+N more".
const MAX_NAMES = 6;

const STATUSES = 'wings86Statuses';
const CUSTOM_ITEMS = 'wings86CustomItems';
const SUBSCRIPTIONS = 'wings86PushSubscriptions';
const META = 'wings86Meta/alerts';

const FORCE = process.env.FORCE_SEND === 'true';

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

// Weekday, hour and date in the arena's time zone.
function localNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TIME_ZONE,
      weekday: 'long',
      hour: 'numeric',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(new Date())
      .map((part) => [part.type, part.value])
  );

  return {
    weekday: parts.weekday,
    hour: Number(parts.hour),
    date: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

function listLine(icon, label, names) {
  if (names.length === 0) return null;
  const shown = names.slice(0, MAX_NAMES).join(', ');
  const extra = names.length > MAX_NAMES ? ` +${names.length - MAX_NAMES} more` : '';
  return `${icon} ${label} (${names.length}): ${shown}${extra}`;
}

// Everything currently marked, in the same order as the list on the site.
async function currentlyMarked() {
  const [statusSnap, customSnap, listSnap] = await Promise.all([
    db.collection(STATUSES).get(),
    db.collection(CUSTOM_ITEMS).orderBy('createdAt').get(),
    db.collection(LIST_ITEMS_COLLECTION).orderBy('createdAt').get(),
  ]);

  // The full list: fixed inventory plus items staff kept on it.
  const allItems = leafItems(
    buildInventory(
      listSnap.docs.map((doc) => ({
        id: doc.id,
        label: doc.get('label'),
        categoryId: doc.get('categoryId'),
        sectionId: doc.get('sectionId') || '',
      }))
    )
  );

  // Items already marked "Ordered" don't need ordering again.
  const statusById = new Map(
    statusSnap.docs
      .filter((doc) => !doc.get('orderedAt'))
      .map((doc) => [doc.id, doc.get('status')])
  );

  const out = [];
  const low = [];
  const add = (status, label) => {
    if (status === 'out') out.push(label);
    if (status === 'low') low.push(label);
  };

  // Only items still on the list (ignores marks left on removed items).
  for (const item of allItems) {
    add(statusById.get(item.id), item.fullLabel || item.label);
  }

  customSnap.forEach((doc) => add(doc.get('status'), doc.get('label')));

  return { out, low };
}

async function sendToAllDevices(payload) {
  setVapidDetails(
    process.env.VAPID_SUBJECT || SITE_URL,
    requireEnv('VAPID_PUBLIC_KEY'),
    requireEnv('VAPID_PRIVATE_KEY')
  );

  const subs = await db.collection(SUBSCRIPTIONS).get();

  if (subs.empty) {
    console.log('No device has alerts turned on.');
    return;
  }

  let sent = 0;

  await Promise.all(
    subs.docs.map(async (doc) => {
      try {
        await sendNotification(doc.get('subscription'), payload, {
          TTL: 24 * 60 * 60, // keep trying for a day if the phone is offline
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
  const now = localNow();
  const metaRef = db.doc(META);

  if (!FORCE) {
    if (now.weekday !== SEND_WEEKDAY || now.hour < SEND_HOUR) {
      console.log(`Not time yet (${now.weekday} ${now.hour}:00 ${TIME_ZONE}).`);
      return;
    }

    const meta = await metaRef.get();

    if (meta.exists && meta.get('lastWeeklySent') === now.date) {
      console.log(`This week's summary was already sent (${now.date}).`);
      return;
    }
  }

  const { out, low } = await currentlyMarked();
  const total = out.length + low.length;

  const payload = JSON.stringify(
    total === 0
      ? {
          title: 'Nothing needs ordering this week',
          body: 'No items are marked low or out.',
          url: SITE_URL,
          tag: 'wings-86-weekly',
        }
      : {
          title: `Weekly order list: ${total} ${total === 1 ? 'item' : 'items'}`,
          body: [listLine('🚫', 'Out', out), listLine('⚠️', 'Low', low)]
            .filter(Boolean)
            .join('\n'),
          url: SITE_URL,
          tag: 'wings-86-weekly',
        }
  );

  console.log(`${out.length} out, ${low.length} low.${FORCE ? ' (manual run)' : ''}`);
  await sendToAllDevices(payload);

  // Manual test runs don't count as this week's summary.
  if (!FORCE) {
    await metaRef.set({ lastWeeklySent: now.date }, { merge: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
