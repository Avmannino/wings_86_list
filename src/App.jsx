import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Ban,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  Cloud,
  CupSoda,
  GlassWater,
  Layers,
  ClipboardList,
  Copy,
  ListPlus,
  MapPin,
  PackageCheck,
  RotateCcw,
  Sandwich,
  Search,
  ShoppingCart,
  Tag,
  Trash2,
  TriangleAlert,
  WifiOff,
  X,
} from 'lucide-react';

import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  writeBatch,
} from 'firebase/firestore';

import wingsLogo from './assets/wings-logo-badge.png';
import {
  LIST_DESTINATIONS,
  LIST_ITEMS_COLLECTION,
  buildInventory,
  leafItems,
  listItemId,
} from './data/listItems';
import { db, firebaseConfigured } from './lib/firebase';
import {
  disableAlerts,
  enableAlerts,
  getAlertState,
  shouldOfferAlerts,
} from './lib/push';

const STORAGE_KEY = 'wings-86-list-statuses-v1';
const COLLECTION_NAME = 'wings86Statuses';

// One-off requests saved by older versions of this page. Nothing creates
// them any more; any that turn up are moved onto the list automatically.
const OLD_REQUESTS_COLLECTION = 'wings86CustomItems';

const ITEM_MAX_LENGTH = 80;

// "Where it's kept" notes, keyed by item ID.
const LOCATIONS_COLLECTION = 'wings86Locations';
const LOCATIONS_KEY = 'wings-86-list-locations-v1';
const LOCATION_MAX_LENGTH = 120;

function readLocalLocations() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCATIONS_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

// Items staff added to the list (browser-only preview mode).
const LIST_KEY = 'wings-86-list-kept-items-v1';

function readLocalListItems() {
  try {
    const raw = JSON.parse(localStorage.getItem(LIST_KEY) || '[]');

    return Array.isArray(raw)
      ? raw.filter((item) => item && typeof item.label === 'string')
      : [];
  } catch {
    return [];
  }
}

// ---------- Search suggestions ----------

// Lowercase, strip accents (jalapeño → jalapeno), straighten quotes/dashes.
// Keeps the same length so match positions line up with the original text.
function normalize(text) {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’‘]/g, "'")
    .replace(/[–—]/g, '-');
}

// Everything you can jump to: products with flavors, flavors, and items.
const buildSearchIndex = (inventory) => inventory.flatMap((category) =>
  category.sections.flatMap((section) => {
    const where = [category.title, section.title].filter(Boolean).join(' · ');

    return section.items.flatMap((item) => {
      if (!item.variants) {
        return [{
          kind: 'item',
          id: item.id,
          label: item.label,
          where,
          categoryId: category.id,
          groupId: null,
          item: { ...item, icon: item.icon || category.icon },
        }];
      }

      return [
        {
          kind: 'group',
          id: item.id,
          label: item.label,
          where: `${item.variants.length} ${item.variantWord || category.variantWord || 'flavors'} · ${where}`,
          categoryId: category.id,
          groupId: item.id,
          item: { ...item, icon: item.icon || category.icon },
        },
        ...item.variants.map((variant) => ({
          kind: 'item',
          id: variant.id,
          label: variant.fullLabel,
          where,
          categoryId: category.id,
          groupId: item.id,
          item: { ...variant, icon: variant.icon || category.icon },
        })),
      ];
    });
  })
).map((entry, order) => ({
  ...entry,
  order,
  key: normalize(entry.label),
  whereKey: normalize(entry.where),
}));

function matchScore(entry, query) {
  const { key } = entry;
  let score = 0;

  if (key.startsWith(query)) score = 100;
  else if (key.split(/[\s\-&,()/]+/).some((word) => word.startsWith(query))) score = 80;
  else if (key.includes(query)) score = 60;
  else {
    const words = query.split(/\s+/).filter(Boolean);
    if (words.length > 1 && words.every((word) => key.includes(word))) score = 50;
    else if (entry.whereKey.includes(query)) score = 15;
  }

  // Show "Gatorade (8 flavors)" ahead of its individual flavors.
  return score && entry.kind === 'group' ? score + 5 : score;
}

function findSuggestions(query, searchIndex, limit = 8) {
  const q = normalize(query).trim();
  if (!q) return [];

  return searchIndex
    .map((entry) => ({ entry, score: matchScore(entry, q) }))
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.entry.label.length - b.entry.label.length ||
        a.entry.order - b.entry.order
    )
    .slice(0, limit)
    .map(({ entry }) => entry);
}

// Bold the part of a name that matches what was typed.
function Highlight({ text, query }) {
  const q = normalize(query).trim();
  const index = q ? normalize(text).indexOf(q) : -1;

  if (index < 0) return text;

  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + q.length)}</mark>
      {text.slice(index + q.length)}
    </>
  );
}

// Lookups derived from the inventory (the fixed list plus kept items).
function deriveIndexes(inventory) {
  const allItems = leafItems(inventory);

  return {
    allItems,

    // Readable name for each checkable item, saved with its status so the
    // manager's alert can say "Gatorade – Blue" instead of an ID.
    itemLabels: Object.fromEntries(
      allItems.map((item) => [item.id, item.fullLabel || item.label])
    ),

    // Names already on the list, to stop duplicates being added.
    knownLabels: new Set(
      allItems.flatMap((item) =>
        [item.label, item.fullLabel]
          .filter(Boolean)
          .map((label) => label.toLowerCase())
      )
    ),

    // Every checkable item with its full name and where it sits on the
    // list, in site order — used by the "Needs ordering" summary.
    orderItems: inventory.flatMap((category) =>
      category.sections.flatMap((section) =>
        section.items.flatMap((item) =>
          (item.variants ?? [item]).map((entry) => ({
            item: { ...entry, icon: entry.icon || category.icon },
            label: entry.fullLabel || entry.label,
            where: [category.title, section.title].filter(Boolean).join(' · '),
          }))
        )
      )
    ),

    // Every checkable item in each category (used for header badges).
    categoryItems: Object.fromEntries(
      inventory.map((category) => [
        category.id,
        category.items.flatMap((item) => item.variants ?? [item]),
      ])
    ),

    // Full flavor list for each product (used for its low / out badges).
    groupFlavors: Object.fromEntries(
      inventory.flatMap((category) =>
        category.items
          .filter((item) => item.variants)
          .map((item) => [item.id, item.variants])
      )
    ),

    searchIndex: buildSearchIndex(inventory),
  };
}

const categoryIcons = {
  drinks: CupSoda,
  food: Sandwich,
  smoothies: GlassWater,
  supplies: Layers,
  misc: ListPlus,
};

// Read locally saved statuses when Firebase is not connected.
function readLocalStatuses() {
  try {
    const raw = JSON.parse(
      localStorage.getItem(STORAGE_KEY) || '{}'
    );

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }

    return Object.fromEntries(
      Object.entries(raw).filter(
        ([, value]) => value === 'low' || value === 'out'
      )
    );
  } catch {
    return {};
  }
}

// Product photo, falling back to an emoji when missing or broken.
function ItemIcon({ item, fallback }) {
  const [broken, setBroken] = useState(false);

  if (item.image && !broken) {
    return (
      <span className="item-icon item-photo" aria-hidden="true">
        <img
          src={`${import.meta.env.BASE_URL}${item.image}`}
          alt=""
          loading="lazy"
          onError={() => setBroken(true)}
        />
      </span>
    );
  }

  return (
    <span className="item-icon" aria-hidden="true">
      {item.icon || fallback}
    </span>
  );
}

// Low Stock or Out of Stock toggle.
function StatusChoice({ type, selected, item, disabled, onChoose }) {
  const text = type === 'low' ? 'Low Stock' : 'Out of Stock';

  return (
    <label
      className={`choice choice-${type} ${
        selected ? 'choice-selected' : ''
      } ${disabled ? 'choice-disabled' : ''}`}
    >
      <input
        type="checkbox"
        checked={selected}
        disabled={disabled}
        aria-label={`${item.fullLabel || item.label}: ${text}`}
        onChange={() => onChoose(item.id, type)}
      />

      <span className="choice-box" aria-hidden="true">
        {selected && <Check size={12} strokeWidth={3.5} />}
      </span>

      <span>{text}</span>
    </label>
  );
}

// Form for adding an item that isn't on the list. Submitting opens the
// AddItemDialog (where it goes → Low or Out); the box clears once added.
function AddItemForm({ onAdd, disabled }) {
  const [text, setText] = useState('');
  const empty = !text.trim();

  return (
    <form
      className="add-item"
      onSubmit={(event) => {
        event.preventDefault();
        if (!empty) onAdd(text, () => setText(''));
      }}
    >
      <label className="add-item-label" htmlFor="add-item-input">
        Need something that isn’t on the list?
      </label>

      <div className="add-item-row">
        <input
          id="add-item-input"
          className="add-item-input"
          type="text"
          autoComplete="off"
          maxLength={ITEM_MAX_LENGTH}
          placeholder="Type an item, e.g. Zip ties"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />

        <div className="add-item-actions">
          <button
            type="submit"
            className="add-button add-list"
            disabled={empty || disabled}
          >
            <ListPlus size={15} />
            Add to list
          </button>
        </div>
      </div>
    </form>
  );
}

// Adding an item: 1) where it belongs, 2) Low or Out — then it's added.
// If the name is already on the list (`existing`), it skips straight to
// Low / Out for that item.
function AddItemDialog({
  label,
  existing,
  location,
  busy,
  onAdd,
  onMarkExisting,
  onCancel,
}) {
  const [step, setStep] = useState(existing ? 'status' : 'where');
  const [destination, setDestination] = useState(
    LIST_DESTINATIONS.find((d) => d.categoryId === 'misc')?.value ||
      LIST_DESTINATIONS[0].value
  );
  useEscape(onCancel, busy);

  const chosen = LIST_DESTINATIONS.find((d) => d.value === destination);

  function pick(status) {
    if (existing) onMarkExisting(status);
    else onAdd(chosen.categoryId, chosen.sectionId, status);
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <form
        className="confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-title"
        onSubmit={(event) => {
          event.preventDefault();
          setStep('status');
        }}
      >
        <div className="modal-icon modal-icon-keep">
          <ListPlus size={22} />
        </div>

        {step === 'where' ? (
          <>
            <p className="add-step">Step 1 of 2</p>
            <h2 id="add-title">Where does “{label}” belong?</h2>

            <label className="keep-label" htmlFor="add-destination">
              Category
            </label>

            <select
              id="add-destination"
              className="keep-select"
              value={destination}
              onChange={(event) => setDestination(event.target.value)}
              autoFocus
            >
              {DESTINATION_GROUPS.map((group) => (
                <optgroup key={group.title} label={group.title}>
                  {group.options.map((dest) => (
                    <option key={dest.value} value={dest.value}>
                      {dest.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>

            <div className="modal-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={onCancel}
              >
                Cancel
              </button>

              <button type="submit" className="keep-confirm">
                Next
              </button>
            </div>
          </>
        ) : (
          <>
            {existing ? (
              <>
                <h2 id="add-title">“{existing.label}” is already on the list</h2>
                <p>
                  It’s under <strong>{existing.where}</strong>. Is it low or
                  out of stock?
                </p>
                {location && (
                  <p className="out-check-location">
                    <MapPin size={16} />
                    Usually kept in: {location}
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="add-step">Step 2 of 2</p>
                <h2 id="add-title">Is “{label}” low or out of stock?</h2>
                <p>
                  It’ll be added to <strong>{chosen.categoryTitle}
                  {chosen.label !== chosen.categoryTitle ? ` · ${chosen.label}` : ''}
                  </strong> on every device.
                </p>
              </>
            )}

            <div className="status-picks">
              <button
                type="button"
                className="status-pick status-pick-low"
                onClick={() => pick('low')}
                disabled={busy}
              >
                <TriangleAlert size={20} />
                Low Stock
              </button>

              <button
                type="button"
                className="status-pick status-pick-out"
                onClick={() => pick('out')}
                disabled={busy}
              >
                <Ban size={20} />
                Out of Stock
              </button>
            </div>

            <div className="modal-actions">
              {!existing && (
                <button
                  type="button"
                  className="secondary-button location-clear"
                  onClick={() => setStep('where')}
                  disabled={busy}
                >
                  Back
                </button>
              )}

              <button
                type="button"
                className="secondary-button"
                onClick={onCancel}
                disabled={busy}
              >
                Cancel
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

// Items marked "Ordered" clear (mark and all) this long after ordering.
const ORDERED_DAYS = 4;
const ORDERED_TTL = ORDERED_DAYS * 24 * 60 * 60 * 1000;

function shortDate(ms) {
  return new Date(ms).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

// Quick-glance list of everything marked Out / Low, for whoever orders,
// plus what's already been ordered. Always starts open.
function OrderSummary({ out, low, ordered, pendingIds, onOrdered, onUndo }) {
  const [collapsed, setCollapsed] = useState(false);
  const [copied, setCopied] = useState(false);
  const total = out.length + low.length;

  function toggle() {
    setCollapsed((previous) => !previous);
  }

  async function copyList() {
    const date = new Date().toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    });
    const block = (title, entries) =>
      entries.length
        ? [`${title} (${entries.length})`, ...entries.map((e) => `- ${e.label}`)]
        : [];

    const text = [
      `Wings Arena 86 List — needs ordering (${date})`,
      '',
      ...block('OUT OF STOCK', out),
      ...(out.length && low.length ? [''] : []),
      ...block('LOW STOCK', low),
    ].join('\n');

    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  function column(type, title, entries) {
    return (
      <div className={`summary-column summary-${type}`}>
        <h3>
          {type === 'out' ? <Ban size={15} /> : <TriangleAlert size={15} />}
          {title}
          <span>{entries.length}</span>
        </h3>

        {entries.length === 0 ? (
          <p className="summary-none">None</p>
        ) : (
          <ul>
            {entries.map((entry) => (
              <li className="summary-row" key={entry.item.id}>
                <ItemIcon item={entry.item} fallback="📦" />
                <div className="summary-name">
                  <strong>{entry.label}</strong>
                  <span>{entry.where}</span>
                  {entry.location && (
                    <span className="summary-location">
                      <MapPin size={11} />
                      {entry.location}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  className="ordered-button"
                  title="Tap once you've placed the order"
                  disabled={pendingIds.has(entry.item.id)}
                  onClick={() => onOrdered(entry.item.id)}
                >
                  <ShoppingCart size={14} />
                  Mark as ordered
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  function orderedSection() {
    return (
      <div className="summary-ordered">
        <h3>
          <PackageCheck size={15} />
          Ordered
          <span>{ordered.length}</span>
        </h3>

        <ul>
          {ordered.map((entry) => (
            <li className="summary-row" key={entry.item.id}>
              <ItemIcon item={entry.item} fallback="📦" />
              <div className="summary-name">
                <strong>{entry.label}</strong>
                <span>
                  {entry.status === 'out' ? 'Out' : 'Low'} · ordered{' '}
                  {shortDate(entry.orderedAt)} · clears{' '}
                  {shortDate(entry.orderedAt + ORDERED_TTL)}
                </span>
              </div>

              <button
                type="button"
                className="undo-button"
                title="Move back to Needs ordering"
                disabled={pendingIds.has(entry.item.id)}
                onClick={() => onUndo(entry.item.id)}
              >
                Undo
              </button>
            </li>
          ))}
        </ul>

        <p className="summary-ordered-note">
          Ordered items clear from the list automatically {ORDERED_DAYS} days
          after they’re ordered.
        </p>
      </div>
    );
  }

  return (
    <section
      className={`order-summary ${collapsed ? 'summary-collapsed' : ''}`}
      aria-labelledby="order-summary-title"
    >
      <div className="summary-header">
        <button
          type="button"
          className="summary-toggle"
          aria-expanded={!collapsed}
          aria-controls="order-summary-body"
          onClick={toggle}
        >
          <ClipboardList size={20} />
          <h2 id="order-summary-title">Needs ordering</h2>
          <span className="summary-total">{total}</span>
          <ChevronDown size={19} className="summary-chevron" />
        </button>

        {total > 0 && (
          <button type="button" className="summary-copy" onClick={copyList}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
            {copied ? 'Copied' : 'Copy list'}
          </button>
        )}
      </div>

      <div className="collapse-panel" id="order-summary-body" inert={collapsed}>
        <div className="collapse-panel-inner">
          {total === 0 ? (
            <p className="summary-empty">
              {ordered.length > 0
                ? 'Nothing else needs ordering right now. 🎉'
                : 'Nothing is marked low or out right now. 🎉'}
            </p>
          ) : (
            <div className="summary-columns">
              {column('out', 'Out of stock', out)}
              {column('low', 'Low stock', low)}
            </div>
          )}

          {ordered.length > 0 && orderedSection()}
        </div>
      </div>
    </section>
  );
}

// Manager's on/off switch for push alerts (shown in the installed phone app).
function ManagerAlerts() {
  const [state, setState] = useState('checking');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    getAlertState()
      .then(setState)
      .catch(() => setState('unsupported'));
  }, []);

  // Hide the message after a few seconds.
  useEffect(() => {
    if (!message) return undefined;
    const timer = setTimeout(() => setMessage(''), 7000);
    return () => clearTimeout(timer);
  }, [message]);

  async function toggle() {
    if (state === 'needs-install') {
      setMessage(
        'On iPhone, tap Share → Add to Home Screen, then open 86 List from your home screen to turn on alerts.'
      );
      return;
    }

    if (state === 'unsupported') {
      setMessage('This browser can’t receive notifications.');
      return;
    }

    if (state === 'denied') {
      setMessage(
        'Notifications are blocked. Turn them on in Settings → Notifications → 86 List.'
      );
      return;
    }

    setBusy(true);
    setMessage('');

    try {
      if (state === 'on') {
        await disableAlerts();
        setState('off');
        setMessage('Alerts are off on this device.');
      } else {
        await enableAlerts();
        setState('on');
        setMessage(
          'Alerts are on. You’ll get a summary of low and out items every Monday at 8 AM.'
        );
      }
    } catch (error) {
      setMessage(error.message || 'Could not change alerts. Try again.');
      setState(await getAlertState().catch(() => 'unsupported'));
    } finally {
      setBusy(false);
    }
  }

  const on = state === 'on';

  return (
    <div className="alerts">
      <button
        type="button"
        className={`alerts-button ${on ? 'alerts-on' : ''}`}
        aria-pressed={on}
        disabled={busy || state === 'checking'}
        onClick={toggle}
      >
        {on ? <Bell size={16} /> : <BellOff size={16} />}
        <span>
          {busy ? 'Working…' : on ? 'Alerts on' : 'Alerts off'}
        </span>
      </button>

      {message && (
        <p className="alerts-message" role="status">
          {message}
        </p>
      )}
    </div>
  );
}

// Categories and sub-groups for the "Where does it belong?" picker.
const DESTINATION_GROUPS = LIST_DESTINATIONS.reduce((groups, dest) => {
  const last = groups[groups.length - 1];
  if (last && last.title === dest.categoryTitle) last.options.push(dest);
  else groups.push({ title: dest.categoryTitle, options: [dest] });
  return groups;
}, []);

// Close a popup with Escape (unless it's busy saving).
function useEscape(onCancel, busy) {
  useEffect(() => {
    function onKeyDown(event) {
      if (event.key === 'Escape' && !busy) onCancel();
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel]);
}

// Popup for adding or editing where an item is kept.
function LocationDialog({ label, initial, busy, onSave, onClear, onCancel }) {
  const [text, setText] = useState(initial || '');
  useEscape(onCancel, busy);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <form
        className="confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="location-title"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) onSave(text.trim());
        }}
      >
        <div className="modal-icon modal-icon-keep">
          <MapPin size={22} />
        </div>

        <h2 id="location-title">Where is “{label}” kept?</h2>

        <p>
          Shown under the item on every device, and as a reminder before
          anyone marks it Out of Stock.
        </p>

        <label className="keep-label" htmlFor="location-input">
          Location
        </label>

        <input
          id="location-input"
          className="keep-select location-input"
          type="text"
          autoComplete="off"
          maxLength={LOCATION_MAX_LENGTH}
          placeholder="e.g. Back pantry, top shelf"
          value={text}
          onChange={(event) => setText(event.target.value)}
          disabled={busy}
          autoFocus
        />

        <div className="modal-actions">
          {initial && (
            <button
              type="button"
              className="secondary-button location-clear"
              onClick={onClear}
              disabled={busy}
            >
              Remove location
            </button>
          )}

          <button
            type="button"
            className="secondary-button"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </button>

          <button
            type="submit"
            className="keep-confirm"
            disabled={busy || !text.trim()}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}

// "Did you check?" popup before marking an item with a location as Out.
function ConfirmOutDialog({ label, location, onConfirm, onCancel }) {
  useEscape(onCancel, false);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className="confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="out-check-title"
        aria-describedby="out-check-description"
      >
        <div className="modal-icon modal-icon-keep">
          <MapPin size={22} />
        </div>

        <h2 id="out-check-title">Did you check where it’s kept?</h2>

        <p id="out-check-description">
          <strong>{label}</strong> is usually kept in:
        </p>

        <p className="out-check-location">
          <MapPin size={16} />
          {location}
        </p>

        <p>Only mark it Out of Stock if there are none left there.</p>

        <div className="modal-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={onCancel}
            autoFocus
          >
            I’ll check
          </button>

          <button type="button" className="danger-button" onClick={onConfirm}>
            Mark Out of Stock
          </button>
        </div>
      </div>
    </div>
  );
}

// Confirmation popup for resetting every item.
function ConfirmReset({ count, busy, onConfirm, onCancel }) {
  useEffect(() => {
    function onKeyDown(event) {
      if (event.key === 'Escape' && !busy) {
        onCancel();
      }
    }

    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [busy, onCancel]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div
        className="confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="reset-title"
        aria-describedby="reset-description"
      >
        <div className="modal-icon">
          <Trash2 size={22} />
        </div>

        <h2 id="reset-title">Reset the entire list?</h2>

        <p id="reset-description">
          This will clear{' '}
          <strong>
            all {count} marked {count === 1 ? 'item' : 'items'}
          </strong>
          , including items hidden by your current search or filter.
          {firebaseConfigured
            ? ' The reset will appear on every connected computer.'
            : ' This reset affects this browser only.'}
        </p>

        <p className="modal-warning">This action cannot be undone.</p>

        <div className="modal-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </button>

          <button
            type="button"
            className="danger-button"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? 'Resetting…' : 'Yes, reset all'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Main application.
export default function App() {
  const [statuses, setStatuses] = useState(() =>
    firebaseConfigured ? {} : readLocalStatuses()
  );

  // When each item was marked "Ordered" (ms), for items still in Ordered.
  const [orderedAt, setOrderedAt] = useState({});
  const rawStatusDocs = useRef({});
  const clearedOrders = useRef(new Set());

  // Turn the status documents into marks + ordered times. Orders older than
  // ORDERED_TTL are dropped and their documents deleted (clears the mark).
  function applyStatusDocs() {
    const now = Date.now();
    const nextStatuses = {};
    const nextOrdered = {};

    for (const [id, data] of Object.entries(rawStatusDocs.current)) {
      if (data.status !== 'low' && data.status !== 'out') continue;

      if (data.orderedAt) {
        if (now - data.orderedAt >= ORDERED_TTL) {
          if (!clearedOrders.current.has(id)) {
            clearedOrders.current.add(id);
            deleteDoc(doc(db, COLLECTION_NAME, id)).catch(() =>
              clearedOrders.current.delete(id)
            );
          }
          continue;
        }

        nextOrdered[id] = data.orderedAt;
      }

      nextStatuses[id] = data.status;
    }

    setStatuses(nextStatuses);
    setOrderedAt(nextOrdered);
  }

  const [ready, setReady] = useState(!firebaseConfigured);
  const [syncError, setSyncError] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [pending, setPending] = useState(() => new Set());
  const [expanded, setExpanded] = useState(() => new Set());

  // Search suggestions dropdown.
  const searchRef = useRef(null);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [flash, setFlash] = useState(null); // { id, n } of the row to highlight
  // Category cards start closed on every load; tap a header to open one.
  const [openCategories, setOpenCategories] = useState(() => new Set());

  function toggleCategory(categoryId) {
    setOpenCategories((previous) => {
      const next = new Set(previous);

      if (next.has(categoryId)) {
        next.delete(categoryId);
      } else {
        next.add(categoryId);
      }

      return next;
    });
  }
  const [showReset, setShowReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  // Requests saved by older versions of this page (see the move below).
  const [oldRequests, setOldRequests] = useState([]);
  const movedRequests = useRef(new Set());

  useEffect(() => {
    if (!firebaseConfigured) return undefined;

    return onSnapshot(
      collection(db, OLD_REQUESTS_COLLECTION),
      (snapshot) => {
        setOldRequests(
          snapshot.docs
            .map((document) => ({ id: document.id, ...document.data() }))
            .filter((request) => typeof request.label === 'string')
        );
      },
      () => {} // Nothing to move if they can't be read.
    );
  }, []);

  // Items staff added to the list, shared on every device.
  const [listReady, setListReady] = useState(false);
  const [listItems, setListItems] = useState(() =>
    firebaseConfigured ? [] : readLocalListItems()
  );

  useEffect(() => {
    if (!firebaseConfigured) {
      const onStorage = (event) => {
        if (event.key === LIST_KEY) {
          setListItems(readLocalListItems());
        }
      };

      window.addEventListener('storage', onStorage);

      return () => {
        window.removeEventListener('storage', onStorage);
      };
    }

    return onSnapshot(
      collection(db, LIST_ITEMS_COLLECTION),
      (snapshot) => {
        const next = [];

        snapshot.forEach((document) => {
          const data = document.data();

          if (
            typeof data.label !== 'string' ||
            typeof data.categoryId !== 'string'
          ) {
            return;
          }

          next.push({
            id: document.id,
            label: data.label,
            categoryId: data.categoryId,
            sectionId: data.sectionId || '',
            createdAt: data.createdAt?.toMillis?.() ?? Date.now(),
          });
        });

        next.sort((a, b) => a.createdAt - b.createdAt);
        setListItems(next);
        setListReady(true);
      },
      (error) => {
        setSyncError(
          error.code === 'permission-denied'
            ? 'Access denied for added items. Update your Firestore Security Rules.'
            : 'Could not load added items. Check your connection.'
        );
      }
    );
  }, []);

  useEffect(() => {
    if (!firebaseConfigured) {
      try {
        localStorage.setItem(LIST_KEY, JSON.stringify(listItems));
      } catch {
        // Storage unavailable — ignore.
      }
    }
  }, [listItems]);

  // The full list: fixed inventory plus kept items, and its lookups.
  const inventory = useMemo(() => buildInventory(listItems), [listItems]);
  const idx = useMemo(() => deriveIndexes(inventory), [inventory]);

  // "Where it's kept" notes, shared on every device.
  const [locations, setLocations] = useState(() =>
    firebaseConfigured ? {} : readLocalLocations()
  );
  const [locationTarget, setLocationTarget] = useState(null); // { key, label }
  const [savingLocation, setSavingLocation] = useState(false);
  const [outCheck, setOutCheck] = useState(null); // { id, label, location }

  useEffect(() => {
    if (!firebaseConfigured) {
      const onStorage = (event) => {
        if (event.key === LOCATIONS_KEY) setLocations(readLocalLocations());
      };

      window.addEventListener('storage', onStorage);
      return () => window.removeEventListener('storage', onStorage);
    }

    return onSnapshot(
      collection(db, LOCATIONS_COLLECTION),
      (snapshot) => {
        const next = {};

        snapshot.forEach((document) => {
          const text = document.data().text;
          if (typeof text === 'string' && text.trim()) next[document.id] = text;
        });

        setLocations(next);
      },
      (error) => {
        setSyncError(
          error.code === 'permission-denied'
            ? 'Access denied for item locations. Update your Firestore Security Rules.'
            : 'Could not load item locations. Check your connection.'
        );
      }
    );
  }, []);

  useEffect(() => {
    if (!firebaseConfigured) {
      try {
        localStorage.setItem(LOCATIONS_KEY, JSON.stringify(locations));
      } catch {
        // Storage unavailable — ignore.
      }
    }
  }, [locations]);

  async function saveLocation(key, text) {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, LOCATION_MAX_LENGTH);
    if (!clean) return;

    if (!firebaseConfigured) {
      setLocations((previous) => ({ ...previous, [key]: clean }));
      setLocationTarget(null);
      return;
    }

    setSavingLocation(true);

    try {
      await setDoc(doc(db, LOCATIONS_COLLECTION, key), {
        text: clean,
        updatedAt: serverTimestamp(),
      });
      setLocationTarget(null);
    } catch {
      setSyncError('Could not save that location. Try again or check your connection.');
    } finally {
      setSavingLocation(false);
    }
  }

  async function clearLocation(key) {
    if (!firebaseConfigured) {
      setLocations((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
      setLocationTarget(null);
      return;
    }

    setSavingLocation(true);

    try {
      await deleteDoc(doc(db, LOCATIONS_COLLECTION, key));
      setLocationTarget(null);
    } catch {
      setSyncError('Could not remove that location. Try again or check your connection.');
    } finally {
      setSavingLocation(false);
    }
  }

  // Location line under an item's name, or a small pin to add one.
  function renderLocation(key, label) {
    const location = locations[key];
    const edit = () => setLocationTarget({ key, label });

    return location ? (
      <button
        type="button"
        className="location-line"
        title="Edit where it’s kept"
        onClick={edit}
      >
        <MapPin size={12} />
        {location}
      </button>
    ) : (
      <button
        type="button"
        className="location-add"
        title="Add where it’s kept"
        aria-label={`Add where ${label} is kept`}
        onClick={edit}
      >
        <MapPin size={12} />
        Add location
      </button>
    );
  }

  // Listen for stock updates.
  useEffect(() => {
    if (!firebaseConfigured) {
      const onStorage = (event) => {
        if (event.key === STORAGE_KEY) {
          setStatuses(readLocalStatuses());
        }
      };

      window.addEventListener('storage', onStorage);

      return () => {
        window.removeEventListener('storage', onStorage);
      };
    }

    const unsubscribe = onSnapshot(
      collection(db, COLLECTION_NAME),
      (snapshot) => {
        const raw = {};

        snapshot.forEach((document) => {
          // 'estimate' gives a just-pressed "Ordered" its time right away.
          const data = document.data({ serverTimestamps: 'estimate' });

          raw[document.id] = {
            status: data.status,
            orderedAt: data.orderedAt?.toMillis?.() ?? null,
          };
        });

        rawStatusDocs.current = raw;
        applyStatusDocs();
        setReady(true);
        setSyncError('');
      },
      (error) => {
        setReady(false);

        setSyncError(
          error.code === 'permission-denied'
            ? 'Access denied. Check your Firestore Security Rules.'
            : 'Could not synchronize the list. Check your connection.'
        );
      }
    );

    // Re-check hourly so orders clear on pages left open for days.
    const recheck = setInterval(applyStatusDocs, 60 * 60 * 1000);

    return () => {
      unsubscribe();
      clearInterval(recheck);
    };
  }, []);

  // Save browser-only statuses in local preview mode.
  useEffect(() => {
    if (!firebaseConfigured) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(statuses));
    }
  }, [statuses]);

  // Live summary counters.
  const counts = useMemo(() => {
    const data = { low: 0, out: 0 };

    for (const item of idx.allItems) {
      const status = statuses[item.id];

      if (status === 'low' || status === 'out') {
        data[status]++;
      }
    }

    return data;
  }, [statuses, idx]);

  // Search and filter inventory (flavors are matched individually).
  const visibleCategories = useMemo(() => {
    const query = search.trim().toLowerCase();
    const has = (text) => (text || '').toLowerCase().includes(query);
    const statusOk = (item) =>
      filter === 'all' || statuses[item.id] === filter;

    const filterItems = (items, parentMatch) =>
      items.flatMap((item) => {
        const itemMatch =
          parentMatch || has(item.label) || has(item.note);

        if (item.variants) {
          const variants = item.variants.filter(
            (variant) =>
              (itemMatch || has(variant.label)) && statusOk(variant)
          );

          return variants.length ? [{ ...item, variants }] : [];
        }

        return itemMatch && statusOk(item) ? [item] : [];
      });

    return inventory.map((category) => {
      const categoryMatch = !query || has(category.title);

      const sections = category.sections
        .map((section) => ({
          ...section,
          items: filterItems(
            section.items,
            categoryMatch || (section.title && has(section.title))
          ),
        }))
        .filter((section) => section.items.length > 0);

      return {
        ...category,
        sections,
        items: sections.flatMap((section) => section.items),
      };
    }).filter((category) => category.items.length > 0);
  }, [search, filter, statuses, inventory]);

  // Split cards into two balanced columns so opening a dropdown
  // never moves cards from one column to the other.
  const columns = useMemo(() => {
    const cols = [[], []];
    const heights = [0, 0];

    visibleCategories.forEach((category, index) => {
      const target = heights[0] <= heights[1] ? 0 : 1;
      cols[target].push({ category, index });
      heights[target] +=
        category.items.length + category.sections.length + 2;
    });

    return cols;
  }, [visibleCategories]);

  // Searching or filtering opens every dropdown with a match.
  const forceOpen = Boolean(search.trim()) || filter !== 'all';

  function toggleGroup(groupId) {
    setExpanded((previous) => {
      const next = new Set(previous);

      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }

      return next;
    });
  }

  // A row with its own Low / Out checkboxes.
  function renderCheckRow(item, fallback, extraClass = '') {
    const status = statuses[item.id];
    const disabled = pending.has(item.id) || resetting;
    const rowId = `item-${item.id}`;

    return (
      <li
        id={rowId}
        className={`item-row ${extraClass} ${
          status ? `item-row-${status}` : ''
        } ${flash?.id === rowId ? 'row-flash' : ''}`}
        key={item.id}
      >
        <ItemIcon item={item} fallback={fallback} />

        <div className="item-name">
          <strong>{item.label}</strong>
          {item.note && <span>({item.note})</span>}
          {orderedAt[item.id] && (
            <span className="ordered-tag">
              <PackageCheck size={11} />
              Ordered {shortDate(orderedAt[item.id])}
            </span>
          )}
          {renderLocation(item.id, item.fullLabel || item.label)}
        </div>

        <div className="choices">
          <StatusChoice
            item={item}
            type="low"
            selected={status === 'low'}
            disabled={disabled}
            onChoose={chooseStatus}
          />

          <StatusChoice
            item={item}
            type="out"
            selected={status === 'out'}
            disabled={disabled}
            onChoose={chooseStatus}
          />

        </div>
      </li>
    );
  }

  // A product with a dropdown of flavors.
  function renderGroup(item, fallback, variantWord = 'flavors') {
    const open = forceOpen || expanded.has(item.id);
    const allFlavors = idx.groupFlavors[item.id];
    const low = allFlavors.filter((f) => statuses[f.id] === 'low').length;
    const out = allFlavors.filter((f) => statuses[f.id] === 'out').length;
    const panelId = `flavors-${item.id}`;

    return (
      <li
        id={`group-${item.id}`}
        className={`group-item ${open ? 'group-open' : ''} ${
          flash?.id === `group-${item.id}` ? 'row-flash' : ''
        }`}
        key={item.id}
      >
        <button
          type="button"
          className="item-row group-row"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => toggleGroup(item.id)}
        >
          <ItemIcon item={item} fallback={fallback} />

          <div className="item-name">
            <strong>{item.label}</strong>
            <span>
              {allFlavors.length} {variantWord}
              {item.note ? ` · ${item.note}` : ''}
            </span>
          </div>

          <div className="group-meta">
            {low > 0 && (
              <span className="mini-pill mini-low">{low} low</span>
            )}
            {out > 0 && (
              <span className="mini-pill mini-out">{out} out</span>
            )}
            <ChevronDown size={19} className="group-chevron" />
          </div>
        </button>

        {/* Always rendered so it can animate; inert while closed. */}
        <div className="variant-panel" id={panelId} inert={!open}>
          <div className="variant-panel-inner">
            <ul className="variant-list">
              {item.variants.map((variant) =>
                renderCheckRow(variant, fallback, 'variant-row')
              )}
            </ul>
          </div>
        </div>
      </li>
    );
  }

  function renderCategory(category, index) {
    const CategoryIcon = categoryIcons[category.id] || Tag;
    const open = forceOpen || openCategories.has(category.id);
    const panelId = `category-panel-${category.id}`;
    const allStatuses = idx.categoryItems[category.id].map(
      (item) => statuses[item.id]
    );
    const low = allStatuses.filter((s) => s === 'low').length;
    const out = allStatuses.filter((s) => s === 'out').length;

    return (
      <section
        className={`category-card ${open ? '' : 'category-collapsed'}`}
        key={category.id}
        style={{ order: index }}
        aria-labelledby={`category-${category.id}`}
      >
        <h2 className="category-heading" id={`category-${category.id}`}>
          <button
            type="button"
            className="category-header"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => toggleCategory(category.id)}
          >
            <CategoryIcon size={24} strokeWidth={2.2} />
            <span className="category-title">{category.title}</span>

            <span className="category-meta">
              {low > 0 && (
                <span className="mini-pill mini-low">{low} low</span>
              )}
              {out > 0 && (
                <span className="mini-pill mini-out">{out} out</span>
              )}
              <span className="category-count">
                {category.items.length}
              </span>
              <ChevronDown size={20} className="category-chevron" />
            </span>
          </button>
        </h2>

        <div className="collapse-panel" id={panelId} inert={!open}>
          <div className="collapse-panel-inner">
            {category.sections.map((section) => (
              <div className="category-section" key={section.id}>
                {section.title && (
                  <h3 className="section-title">
                    {section.title}
                    <span>{section.items.length}</span>
                  </h3>
                )}

                <ul className="item-list">
                  {section.items.map((item) =>
                    item.variants
                      ? renderGroup(
                          item,
                          category.icon,
                          item.variantWord || category.variantWord
                        )
                      : renderCheckRow(item, category.icon)
                  )}
                </ul>
              </div>
            ))}
          </div>
        </div>
      </section>
    );
  }

  const markedCount = counts.low + counts.out;

  // Everything marked Out / Low, flattened (no dropdowns), in list order.
  const orderList = useMemo(() => {
    const result = { out: [], low: [], ordered: [] };

    for (const entry of idx.orderItems) {
      const id = entry.item.id;
      const status = statuses[id];
      if (status !== 'out' && status !== 'low') continue;

      const row = { ...entry, status, location: locations[id] };

      if (orderedAt[id]) result.ordered.push({ ...row, orderedAt: orderedAt[id] });
      else result[status].push(row);
    }

    result.ordered.sort((a, b) => b.orderedAt - a.orderedAt);
    return result;
  }, [statuses, idx, locations, orderedAt]);

  // Run a status write for one item, showing it as busy meanwhile.
  async function withItemPending(itemId, work, errorMessage) {
    if (pending.has(itemId)) return;

    setPending((previous) => new Set(previous).add(itemId));
    setSyncError('');

    try {
      await work();
    } catch {
      setSyncError(errorMessage);
    } finally {
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(itemId);
        return next;
      });
    }
  }

  // "Ordered": move an item from Needs ordering to Ordered (keeps its mark).
  function markOrdered(itemId) {
    const status = statuses[itemId];
    if (!status) return;

    if (!firebaseConfigured) {
      setOrderedAt((previous) => ({ ...previous, [itemId]: Date.now() }));
      return;
    }

    withItemPending(
      itemId,
      () =>
        setDoc(doc(db, COLLECTION_NAME, itemId), {
          status,
          label: idx.itemLabels[itemId] || itemId,
          updatedAt: serverTimestamp(),
          orderedAt: serverTimestamp(),
        }),
      'Could not mark that as ordered. Try again or check your connection.'
    );
  }

  // Undo: back to Needs ordering.
  function undoOrdered(itemId) {
    const status = statuses[itemId];
    if (!status) return;

    if (!firebaseConfigured) {
      setOrderedAt((previous) => {
        const next = { ...previous };
        delete next[itemId];
        return next;
      });
      return;
    }

    withItemPending(
      itemId,
      () =>
        setDoc(doc(db, COLLECTION_NAME, itemId), {
          status,
          label: idx.itemLabels[itemId] || itemId,
          updatedAt: serverTimestamp(),
        }),
      'Could not undo that. Try again or check your connection.'
    );
  }

  // ---------- Adding an item that isn't on the list ----------
  // The add box opens a dialog: where it belongs → Low or Out. The item is
  // then added straight to the list.
  const [addDraft, setAddDraft] = useState(null); // { label, clear, match }
  const [adding, setAdding] = useState(false);

  function startAdd(rawLabel, clear) {
    const label = rawLabel
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, ITEM_MAX_LENGTH);

    if (label) setAddDraft({ label, clear, match: findListMatch(label) });
  }

  function showItem(categoryId, groupId, rowId) {
    if (categoryId) {
      setOpenCategories((previous) => new Set(previous).add(categoryId));
    }
    if (groupId) {
      setExpanded((previous) => new Set(previous).add(groupId));
    }
    setFlash({ id: rowId, n: Date.now() });
  }

  function finishAdd() {
    addDraft?.clear();
    setAddDraft(null);
  }

  async function addToList(label, categoryId, sectionId, status) {
    setAdding(true);
    setSyncError('');

    try {
      let newId;

      if (!firebaseConfigured) {
        newId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setListItems((previous) => [
          ...previous,
          { id: newId, label, categoryId, sectionId, createdAt: Date.now() },
        ]);
        setStatuses((previous) => ({ ...previous, [listItemId(newId)]: status }));
      } else {
        // One atomic write: the new list item and its Low / Out mark.
        const ref = doc(collection(db, LIST_ITEMS_COLLECTION));
        newId = ref.id;

        const batch = writeBatch(db);
        batch.set(ref, {
          label,
          categoryId,
          sectionId,
          createdAt: serverTimestamp(),
        });
        batch.set(doc(db, COLLECTION_NAME, listItemId(newId)), {
          status,
          label,
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
      }

      finishAdd();
      showItem(categoryId, null, `item-${listItemId(newId)}`);
    } catch {
      setSyncError('Could not add that item. Try again or check your connection.');
    } finally {
      setAdding(false);
    }
  }

  // The typed name is already on the list: just mark that item.
  async function markExisting(match, status) {
    if (statuses[match.id] !== status) {
      await applyStatus(match.id, status);
    }

    finishAdd();
    showItem(match.categoryId, match.groupId, `item-${match.id}`);
  }

  // The list item with this name, if there is one, plus where it sits.
  function findListMatch(label) {
    const name = label.trim().toLowerCase();
    const match = idx.allItems.find((entry) =>
      [entry.label, entry.fullLabel].some(
        (text) => text && text.toLowerCase() === name
      )
    );

    if (!match) return null;

    const place = idx.searchIndex.find(
      (entry) => entry.kind === 'item' && entry.id === match.id
    );

    return {
      id: match.id,
      label: match.fullLabel || match.label,
      where: place?.where || '',
      categoryId: place?.categoryId,
      groupId: place?.groupId,
    };
  }

  // A page left open on an older version can still save a one-off request.
  // Move it onto the list (its own item if the name matches, else Misc.)
  // so it isn't lost.
  useEffect(() => {
    if (!firebaseConfigured || !ready || !listReady) return;

    oldRequests.forEach(async (request) => {
      if (movedRequests.current.has(request.id)) return;
      movedRequests.current.add(request.id);

      const match = findListMatch(request.label);
      const itemId = match ? match.id : listItemId(request.id);
      const batch = writeBatch(db);

      if (!match) {
        // Reusing the request's ID means two devices can't add it twice.
        batch.set(doc(db, LIST_ITEMS_COLLECTION, request.id), {
          label: request.label,
          categoryId: 'misc',
          sectionId: 'misc-all',
          createdAt: serverTimestamp(),
        });
      }

      if (
        (request.status === 'low' || request.status === 'out') &&
        !statuses[itemId]
      ) {
        batch.set(doc(db, COLLECTION_NAME, itemId), {
          status: request.status,
          label: match ? match.label : request.label,
          updatedAt: serverTimestamp(),
        });
      }

      batch.delete(doc(db, OLD_REQUESTS_COLLECTION, request.id));

      try {
        await batch.commit();
      } catch {
        // Another device moved it first.
      }
    });
  }, [oldRequests, ready, listReady]);

  // Logo / title: back to the default home view.
  const [homeKey, setHomeKey] = useState(0);

  function goHome() {
    setSearch('');
    setFilter('all');
    setExpanded(new Set());
    setOpenCategories(new Set());
    setHomeKey((key) => key + 1); // reopens Needs ordering
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  const suggestions = useMemo(
    () => findSuggestions(search, idx.searchIndex),
    [search, idx]
  );

  const showSuggestions = suggestOpen && search.trim().length > 0;

  // Picking a suggestion: show the full list, open the item's card and
  // dropdown, then scroll to it and highlight it.
  function jumpTo(entry) {
    setSuggestOpen(false);
    setActiveIndex(-1);
    setSearch('');
    setFilter('all');

    if (entry.categoryId) {
      setOpenCategories((previous) => new Set(previous).add(entry.categoryId));
    }

    if (entry.groupId) {
      setExpanded((previous) => new Set(previous).add(entry.groupId));
    }

    const rowId =
      entry.kind === 'group' ? `group-${entry.id}` : `item-${entry.id}`;

    setFlash({ id: rowId, n: Date.now() });
    searchRef.current?.blur();
  }

  // Scroll once the open animations finish, then fade the highlight.
  useEffect(() => {
    if (!flash) return undefined;

    const scroll = setTimeout(() => {
      document
        .getElementById(flash.id)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 380);

    const clear = setTimeout(() => setFlash(null), 2600);

    return () => {
      clearTimeout(scroll);
      clearTimeout(clear);
    };
  }, [flash]);

  // Short delay so a tap on a suggestion (phones) lands before it closes.
  function closeSuggestionsSoon() {
    setTimeout(() => setSuggestOpen(false), 150);
  }

  // Keep focus in the search box while clicking a suggestion.
  function keepSearchFocus(event) {
    event.preventDefault();
  }

  function onSearchKeyDown(event) {
    if (event.key === 'Escape') {
      setSuggestOpen(false);
      return;
    }

    if (!showSuggestions || suggestions.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((i) => Math.min(suggestions.length - 1, i + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((i) => Math.max(-1, i - 1));
    } else if (event.key === 'Enter' && activeIndex >= 0) {
      event.preventDefault();
      jumpTo(suggestions[activeIndex]);
    } else if (event.key === 'Enter') {
      setSuggestOpen(false); // keep the filtered list, just close the menu
    }
  }

  function toggleFilter(type) {
    setFilter((current) => (current === type ? 'all' : type));
  }

  // Ask "did you check?" before marking an item with a location as Out.
  function chooseStatus(itemId, choice) {
    const location = locations[itemId];

    if (choice === 'out' && statuses[itemId] !== 'out' && location) {
      setOutCheck({
        id: itemId,
        label: idx.itemLabels[itemId] || itemId,
        location,
      });
      return;
    }

    applyStatus(itemId, choice);
  }

  // Set or clear an item's stock status.
  async function applyStatus(itemId, choice) {
    if (
      pending.has(itemId) ||
      resetting ||
      (firebaseConfigured && !ready)
    ) {
      return;
    }

    const newStatus = statuses[itemId] === choice ? null : choice;

    setSyncError('');

    // Browser-only mode.
    if (!firebaseConfigured) {
      setStatuses((previous) => {
        const next = { ...previous };

        if (newStatus) {
          next[itemId] = newStatus;
        } else {
          delete next[itemId];
        }

        return next;
      });

      return;
    }

    // Shared Firebase mode.
    setPending((previous) => new Set(previous).add(itemId));

    try {
      const ref = doc(db, COLLECTION_NAME, itemId);

      if (newStatus) {
        await setDoc(ref, {
          status: newStatus,
          label: idx.itemLabels[itemId] || itemId,
          updatedAt: serverTimestamp(),
        });
      } else {
        await deleteDoc(ref);
      }
    } catch {
      setSyncError(
        'Could not update that item. Try again or check your connection.'
      );
    } finally {
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(itemId);
        return next;
      });
    }
  }

  // Clear every marked item after confirmation.
  async function resetAll() {
    setResetting(true);
    setSyncError('');

    try {
      if (firebaseConfigured) {
        // Every status doc, including any left from removed items.
        const refs = Object.keys(statuses).map((id) =>
          doc(db, COLLECTION_NAME, id)
        );

        // Delete in small Firestore batches.
        for (let i = 0; i < refs.length; i += 400) {
          const batch = writeBatch(db);

          refs.slice(i, i + 400).forEach((ref) => batch.delete(ref));

          await batch.commit();
        }
      } else {
        setStatuses({});
      }
    } catch {
      setSyncError('The reset did not fully complete. Please try again.');
    } finally {
      setShowReset(false);
      setResetting(false);
    }
  }

  return (
    <div className="app-shell">
      {/* TOP BAR */}
      <header className="topbar">
        <div className="topbar-inner">
          <button
            type="button"
            className="brand"
            onClick={goHome}
            title="Back to the full list"
            aria-label="86 List home"
          >
            <img
              className="logo-mark"
              src={wingsLogo}
              alt=""
              width="52"
              height="52"
            />

            <div className="brand-text">
              <strong>
                THE 86 LIST<span className="title-period"></span>
              </strong>
            </div>
          </button>

          <div className="topbar-right">
            {shouldOfferAlerts() && <ManagerAlerts />}

            <div
              className={`connection-badge ${
                firebaseConfigured
                  ? ready
                    ? 'connection-live'
                    : 'connection-wait'
                  : 'connection-local'
              }`}
            >
              {firebaseConfigured ? <Cloud size={15} /> : <WifiOff size={15} />}

              <span>
                {firebaseConfigured
                  ? ready
                    ? 'Live sync'
                    : 'Connecting…'
                  : 'Local preview'}
              </span>
            </div>
          </div>
        </div>
      </header>

      <main className="page-content">
        {/* LOCAL MODE NOTICE */}
        {!firebaseConfigured && (
          <div className="local-banner">
            <WifiOff size={18} />
            <span>
              <strong>Local preview mode.</strong> Changes are saved on
              this browser only. Add your Firebase settings in{' '}
              <code>.env</code> to sync across computers.
            </span>
          </div>
        )}

        {syncError && (
          <div className="error-banner" role="alert">
            <AlertCircle size={18} />
            <span>{syncError}</span>
          </div>
        )}

        {/* TOOLBAR */}
        <div className="toolbar">
          <div className="search-box">
            <Search size={19} />

            <input
              ref={searchRef}
              type="search"
              placeholder="Search items…"
              aria-label="Search inventory"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={showSuggestions}
              aria-controls="search-suggestions"
              aria-activedescendant={
                showSuggestions && activeIndex >= 0
                  ? `suggestion-${activeIndex}`
                  : undefined
              }
              autoComplete="off"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setSuggestOpen(true);
                setActiveIndex(-1);
              }}
              onFocus={() => setSuggestOpen(true)}
              onBlur={closeSuggestionsSoon}
              onKeyDown={onSearchKeyDown}
            />

            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch('')}
              >
                <X size={16} />
              </button>
            )}

            {showSuggestions && (
              <ul
                className="suggestions"
                id="search-suggestions"
                role="listbox"
                aria-label="Matching items"
                onMouseDown={keepSearchFocus}
              >
                {suggestions.length === 0 ? (
                  <li className="suggestion-empty">
                    No matching items. Add it with the box below.
                  </li>
                ) : (
                  suggestions.map((entry, i) => {
                    const status =
                      entry.kind === 'item' ? statuses[entry.id] : null;

                    return (
                      <li
                        key={`${entry.kind}-${entry.id}`}
                        id={`suggestion-${i}`}
                        role="option"
                        aria-selected={i === activeIndex}
                        className={`suggestion ${
                          i === activeIndex ? 'suggestion-active' : ''
                        }`}
                        onMouseEnter={() => setActiveIndex(i)}
                        onClick={() => jumpTo(entry)}
                      >
                        <ItemIcon item={entry.item} fallback="📦" />

                        <div className="suggestion-name">
                          <strong>
                            <Highlight text={entry.label} query={search} />
                          </strong>
                          <span>{entry.where}</span>
                        </div>

                        {status === 'low' && (
                          <span className="mini-pill mini-low">Low</span>
                        )}
                        {status === 'out' && (
                          <span className="mini-pill mini-out">Out</span>
                        )}
                      </li>
                    );
                  })
                )}
              </ul>
            )}
          </div>

          <span className="toolbar-divider" aria-hidden="true" />

          <button
            type="button"
            className={`count-pill count-low ${
              filter === 'low' ? 'count-active' : ''
            }`}
            aria-pressed={filter === 'low'}
            title="Show only low stock items"
            onClick={() => toggleFilter('low')}
          >
            <TriangleAlert size={18} />
            <span>Low Stock</span>
            <strong>{counts.low}</strong>
          </button>

          <button
            type="button"
            className={`count-pill count-out ${
              filter === 'out' ? 'count-active' : ''
            }`}
            aria-pressed={filter === 'out'}
            title="Show only out of stock items"
            onClick={() => toggleFilter('out')}
          >
            <Ban size={18} />
            <span>Out of Stock</span>
            <strong>{counts.out}</strong>
          </button>

          <span className="toolbar-divider" aria-hidden="true" />

          <button
            type="button"
            className="reset-button"
            disabled={markedCount === 0 || !ready || resetting}
            onClick={() => setShowReset(true)}
          >
            <RotateCcw size={17} />
            Reset All
          </button>
        </div>

        {/* QUICK-GLANCE ORDER LIST */}
        {ready && (
          <OrderSummary
            key={homeKey}
            out={orderList.out}
            low={orderList.low}
            ordered={orderList.ordered}
            pendingIds={pending}
            onOrdered={markOrdered}
            onUndo={undoOrdered}
          />
        )}

        {/* ADD AN ITEM THAT ISN'T ON THE LIST */}
        {ready && (
          <section className="add-card" aria-label="Add an item that isn’t on the list">
            <AddItemForm onAdd={startAdd} disabled={resetting || adding} />
          </section>
        )}

        {/* INVENTORY */}
        {!ready && firebaseConfigured ? (
          <div className="empty-state">
            <Cloud size={30} />
            <h3>Connecting to inventory</h3>
            <p>
              Stock statuses will appear when the database connection is
              ready.
            </p>
          </div>
        ) : visibleCategories.length === 0 ? (
          <div className="empty-state">
            <Search size={30} />
            <h3>No items found</h3>
            <p>
              Try another search or clear the filter. Not on the list? Add it
              with the box above.
            </p>

            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setSearch('');
                setFilter('all');
              }}
            >
              Clear filters
            </button>
          </div>
        ) : (
          <div className="categories-grid">
            {columns.map((column, i) => (
              <div className="category-column" key={i}>
                {column.map(({ category, index }) =>
                  renderCategory(category, index)
                )}
              </div>
            ))}
          </div>
        )}

        <footer className="footer">
          <span>
            WINGS ARENA <span className="footer-divider">/</span> 86 LIST
          </span>

          <span>
            {firebaseConfigured
              ? 'Changes sync automatically.'
              : 'Browser-only preview — Firebase not connected.'}
          </span>

          <span className="footer-credit">
            Product photos:{' '}
            <a
              href="https://world.openfoodfacts.org"
              target="_blank"
              rel="noreferrer"
            >
              Open Food Facts
            </a>{' '}
            (
            <a
              href="https://creativecommons.org/licenses/by-sa/3.0/"
              target="_blank"
              rel="noreferrer"
            >
              CC BY-SA
            </a>
            ) and{' '}
            <a
              href="https://commons.wikimedia.org"
              target="_blank"
              rel="noreferrer"
            >
              Wikimedia Commons
            </a>
            {' · '}
            <a
              href={`${import.meta.env.BASE_URL}items/CREDITS.md`}
              target="_blank"
              rel="noreferrer"
            >
              Full credits
            </a>
          </span>
        </footer>
      </main>

      {addDraft && (
        <AddItemDialog
          label={addDraft.label}
          existing={addDraft.match}
          location={addDraft.match ? locations[addDraft.match.id] : undefined}
          busy={adding}
          onAdd={(categoryId, sectionId, status) =>
            addToList(addDraft.label, categoryId, sectionId, status)
          }
          onMarkExisting={(status) => markExisting(addDraft.match, status)}
          onCancel={() => setAddDraft(null)}
        />
      )}

      {locationTarget && (
        <LocationDialog
          label={locationTarget.label}
          initial={locations[locationTarget.key]}
          busy={savingLocation}
          onSave={(text) => saveLocation(locationTarget.key, text)}
          onClear={() => clearLocation(locationTarget.key)}
          onCancel={() => setLocationTarget(null)}
        />
      )}

      {outCheck && (
        <ConfirmOutDialog
          label={outCheck.label}
          location={outCheck.location}
          onCancel={() => setOutCheck(null)}
          onConfirm={() => {
            setOutCheck(null);
            applyStatus(outCheck.id, 'out');
          }}
        />
      )}

      {showReset && (
        <ConfirmReset
          count={markedCount}
          busy={resetting}
          onConfirm={resetAll}
          onCancel={() => setShowReset(false)}
        />
      )}
    </div>
  );
}
