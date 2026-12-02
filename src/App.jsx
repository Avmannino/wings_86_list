import { useEffect, useMemo, useState } from 'react';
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
  RotateCcw,
  Sandwich,
  Search,
  Tag,
  Trash2,
  TriangleAlert,
  WifiOff,
  X,
} from 'lucide-react';

import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';

import wingsLogo from './assets/wings-logo-badge.png';
import { ALL_ITEMS, INVENTORY } from './data/inventory';
import { db, firebaseConfigured } from './lib/firebase';
import {
  disableAlerts,
  enableAlerts,
  getAlertState,
  shouldOfferAlerts,
} from './lib/push';

// Readable name for each checkable item, saved with its status so the
// manager's alert can say "Gatorade – Blue" instead of an ID.
const ITEM_LABELS = Object.fromEntries(
  ALL_ITEMS.map((item) => [item.id, item.fullLabel || item.label])
);

const STORAGE_KEY = 'wings-86-list-statuses-v1';
const COLLECTION_NAME = 'wings86Statuses';

// Items staff add under Misc. (not part of the fixed inventory).
const CUSTOM_KEY = 'wings-86-list-custom-items-v1';
const CUSTOM_COLLECTION = 'wings86CustomItems';
const CUSTOM_MAX_LENGTH = 80;

function readLocalCustomItems() {
  try {
    const raw = JSON.parse(localStorage.getItem(CUSTOM_KEY) || '[]');

    return Array.isArray(raw)
      ? raw.filter((item) => item && typeof item.label === 'string')
      : [];
  } catch {
    return [];
  }
}

// Names already on the fixed list, to stop duplicates being added.
const KNOWN_LABELS = new Set(
  ALL_ITEMS.flatMap((item) =>
    [item.label, item.fullLabel]
      .filter(Boolean)
      .map((label) => label.toLowerCase())
  )
);

const COLLAPSED_KEY = 'wings-86-list-collapsed-categories-v1';

function readCollapsedCategories() {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

// Every checkable item in each category (used for header badges).
// Every checkable item with its full name and where it sits on the list,
// in site order — used by the "Needs ordering" summary.
const ORDER_ITEMS = INVENTORY.flatMap((category) =>
  category.sections.flatMap((section) =>
    section.items.flatMap((item) =>
      (item.variants ?? [item]).map((entry) => ({
        item: { ...entry, icon: entry.icon || category.icon },
        label: entry.fullLabel || entry.label,
        where: [category.title, section.title].filter(Boolean).join(' · '),
      }))
    )
  )
);

const CATEGORY_ITEMS = Object.fromEntries(
  INVENTORY.map((category) => [
    category.id,
    category.items.flatMap((item) => item.variants ?? [item]),
  ])
);

// Full flavor list for each product (used for its low / out badges).
const GROUP_FLAVORS = Object.fromEntries(
  INVENTORY.flatMap((category) =>
    category.items
      .filter((item) => item.variants)
      .map((item) => [item.id, item.variants])
  )
);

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

// Form for adding an item that isn't on the fixed list.
function AddItemForm({ onAdd, disabled }) {
  const [text, setText] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const empty = !text.trim();

  async function submit(status) {
    if (empty || busy) return;

    setBusy(true);
    const result = await onAdd(text, status);
    setBusy(false);

    if (result.ok) {
      setText('');
      setMessage('');
    } else {
      setMessage(result.message || '');
    }
  }

  return (
    <form
      className="add-item"
      onSubmit={(event) => {
        event.preventDefault();
        submit('low');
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
          maxLength={CUSTOM_MAX_LENGTH}
          placeholder="Type an item, e.g. Zip ties"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setMessage('');
          }}
        />

        <div className="add-item-actions">
          <button
            type="submit"
            className="add-button add-low"
            disabled={empty || busy || disabled}
          >
            <TriangleAlert size={15} />
            Add as Low
          </button>

          <button
            type="button"
            className="add-button add-out"
            disabled={empty || busy || disabled}
            onClick={() => submit('out')}
          >
            <Ban size={15} />
            Add as Out
          </button>
        </div>
      </div>

      {message && (
        <p className="add-item-message" role="status">
          {message}
        </p>
      )}
    </form>
  );
}

const SUMMARY_COLLAPSED_KEY = 'wings-86-list-summary-collapsed-v1';

// Quick-glance list of everything marked Out / Low, for whoever orders.
function OrderSummary({ out, low }) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SUMMARY_COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [copied, setCopied] = useState(false);
  const total = out.length + low.length;

  function toggle() {
    setCollapsed((previous) => {
      try {
        localStorage.setItem(SUMMARY_COLLAPSED_KEY, previous ? '0' : '1');
      } catch {
        // Storage unavailable — ignore.
      }
      return !previous;
    });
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
                </div>
              </li>
            ))}
          </ul>
        )}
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
              Nothing is marked low or out right now. 🎉
            </p>
          ) : (
            <div className="summary-columns">
              {column('out', 'Out of stock', out)}
              {column('low', 'Low stock', low)}
            </div>
          )}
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

// Confirmation popup for resetting every item.
function ConfirmReset({ count, customCount, busy, onConfirm, onCancel }) {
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
          {customCount > 0 && (
            <>
              {' '}It will also remove{' '}
              <strong>
                {customCount} added {customCount === 1 ? 'item' : 'items'}
              </strong>{' '}
              under Misc.
            </>
          )}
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

  const [ready, setReady] = useState(!firebaseConfigured);
  const [syncError, setSyncError] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [pending, setPending] = useState(() => new Set());
  const [expanded, setExpanded] = useState(() => new Set());
  const [collapsedCategories, setCollapsedCategories] = useState(
    readCollapsedCategories
  );

  // Remember which category cards this browser has collapsed.
  useEffect(() => {
    try {
      localStorage.setItem(
        COLLAPSED_KEY,
        JSON.stringify([...collapsedCategories])
      );
    } catch {
      // Storage unavailable (private mode, etc.) — ignore.
    }
  }, [collapsedCategories]);

  function toggleCategory(categoryId) {
    setCollapsedCategories((previous) => {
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
  const [customItems, setCustomItems] = useState(() =>
    firebaseConfigured ? [] : readLocalCustomItems()
  );

  // Listen for items added under Misc.
  useEffect(() => {
    if (!firebaseConfigured) {
      const onStorage = (event) => {
        if (event.key === CUSTOM_KEY) {
          setCustomItems(readLocalCustomItems());
        }
      };

      window.addEventListener('storage', onStorage);

      return () => {
        window.removeEventListener('storage', onStorage);
      };
    }

    return onSnapshot(
      collection(db, CUSTOM_COLLECTION),
      (snapshot) => {
        const next = [];

        snapshot.forEach((document) => {
          const data = document.data();

          if (typeof data.label !== 'string') return;

          next.push({
            id: document.id,
            label: data.label,
            status:
              data.status === 'low' || data.status === 'out'
                ? data.status
                : null,
            createdAt: data.createdAt?.toMillis?.() ?? Date.now(),
          });
        });

        next.sort((a, b) => a.createdAt - b.createdAt);
        setCustomItems(next);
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

  // Save browser-only added items in local preview mode.
  useEffect(() => {
    if (!firebaseConfigured) {
      try {
        localStorage.setItem(CUSTOM_KEY, JSON.stringify(customItems));
      } catch {
        // Storage unavailable — ignore.
      }
    }
  }, [customItems]);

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
        const next = {};

        snapshot.forEach((document) => {
          const status = document.data().status;

          if (status === 'low' || status === 'out') {
            next[document.id] = status;
          }
        });

        setStatuses(next);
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

    return unsubscribe;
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

    const all = [
      ...ALL_ITEMS.map((item) => statuses[item.id]),
      ...customItems.map((item) => item.status),
    ];

    for (const status of all) {
      if (status === 'low' || status === 'out') {
        data[status]++;
      }
    }

    return data;
  }, [statuses, customItems]);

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

    return INVENTORY.map((category) => {
      const categoryMatch = !query || has(category.title);

      // Misc.: the added items, filtered like everything else.
      if (category.custom) {
        const items = customItems.filter(
          (item) =>
            (categoryMatch || has(item.label)) &&
            (filter === 'all' || item.status === filter)
        );

        return { ...category, sections: [], items };
      }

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
    }).filter(
      (category) =>
        category.items.length > 0 ||
        // Keep the add form reachable unless a Low / Out filter is on.
        (category.custom && filter === 'all')
    );
  }, [search, filter, statuses, customItems]);

  // True when a search finds nothing on the fixed list.
  const noListMatches =
    Boolean(search.trim()) &&
    !visibleCategories.some((category) => !category.custom);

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

    return (
      <li
        className={`item-row ${extraClass} ${
          status ? `item-row-${status}` : ''
        }`}
        key={item.id}
      >
        <ItemIcon item={item} fallback={fallback} />

        <div className="item-name">
          <strong>{item.label}</strong>
          {item.note && <span>({item.note})</span>}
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
    const allFlavors = GROUP_FLAVORS[item.id];
    const low = allFlavors.filter((f) => statuses[f.id] === 'low').length;
    const out = allFlavors.filter((f) => statuses[f.id] === 'out').length;
    const panelId = `flavors-${item.id}`;

    return (
      <li
        className={`group-item ${open ? 'group-open' : ''}`}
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
    const open = forceOpen || !collapsedCategories.has(category.id);
    const panelId = `category-panel-${category.id}`;
    const allStatuses = category.custom
      ? customItems.map((item) => item.status)
      : CATEGORY_ITEMS[category.id].map((item) => statuses[item.id]);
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
            {category.custom && (
              <>
                {category.items.length > 0 && (
                  <ul className="item-list">
                    {category.items.map(renderCustomRow)}
                  </ul>
                )}

                <AddItemForm onAdd={addCustomItem} disabled={resetting} />
              </>
            )}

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
                      ? renderGroup(item, category.icon, category.variantWord)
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
    const result = { out: [], low: [] };

    for (const entry of ORDER_ITEMS) {
      const status = statuses[entry.item.id];
      if (status === 'out' || status === 'low') result[status].push(entry);
    }

    for (const item of customItems) {
      if (item.status === 'out' || item.status === 'low') {
        result[item.status].push({
          item: { ...item, icon: '📝' },
          label: item.label,
          where: 'Misc. · Added item',
        });
      }
    }

    return result;
  }, [statuses, customItems]);

  // An added item: same Low / Out toggles, plus a remove button.
  function renderCustomRow(item) {
    const disabled = pending.has(`custom:${item.id}`) || resetting;

    return (
      <li
        className={`item-row custom-row ${
          item.status ? `item-row-${item.status}` : ''
        }`}
        key={item.id}
      >
        <span className="item-icon" aria-hidden="true">
          📝
        </span>

        <div className="item-name">
          <strong>{item.label}</strong>
          <span>Added item</span>
        </div>

        <div className="choices">
          <StatusChoice
            item={item}
            type="low"
            selected={item.status === 'low'}
            disabled={disabled}
            onChoose={toggleCustomStatus}
          />

          <StatusChoice
            item={item}
            type="out"
            selected={item.status === 'out'}
            disabled={disabled}
            onChoose={toggleCustomStatus}
          />

          <button
            type="button"
            className="remove-button"
            aria-label={`Remove ${item.label}`}
            title="Remove"
            disabled={disabled}
            onClick={() => removeCustomItem(item.id)}
          >
            <Trash2 size={15} />
          </button>
        </div>
      </li>
    );
  }

  // Run a Firestore write for an added item, tracking it as pending.
  async function withCustomPending(id, work, errorMessage) {
    const key = `custom:${id}`;

    if (pending.has(key)) return;

    setPending((previous) => new Set(previous).add(key));
    setSyncError('');

    try {
      await work();
    } catch {
      setSyncError(errorMessage);
    } finally {
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  }

  async function addCustomItem(rawLabel, status) {
    const label = rawLabel.trim().replace(/\s+/g, ' ');

    if (!label) return { ok: false };

    if (KNOWN_LABELS.has(label.toLowerCase())) {
      return {
        ok: false,
        message: `“${label}” is already on the list. Search for it above.`,
      };
    }

    // Typing an existing added item again just updates its status.
    const existing = customItems.find(
      (item) => item.label.toLowerCase() === label.toLowerCase()
    );

    if (existing) {
      if (existing.status !== status) {
        await toggleCustomStatus(existing.id, status);
      }
      return { ok: true };
    }

    if (!firebaseConfigured) {
      setCustomItems((previous) => [
        ...previous,
        {
          id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          label,
          status,
          createdAt: Date.now(),
        },
      ]);
      return { ok: true };
    }

    try {
      setSyncError('');
      await addDoc(collection(db, CUSTOM_COLLECTION), {
        label,
        status,
        createdAt: serverTimestamp(),
      });
      return { ok: true };
    } catch {
      return {
        ok: false,
        message: 'Could not add that item. Try again or check your connection.',
      };
    }
  }

  async function toggleCustomStatus(id, choice) {
    const item = customItems.find((entry) => entry.id === id);
    if (!item || resetting) return;

    const newStatus = item.status === choice ? null : choice;

    if (!firebaseConfigured) {
      setCustomItems((previous) =>
        previous.map((entry) =>
          entry.id === id ? { ...entry, status: newStatus } : entry
        )
      );
      return;
    }

    await withCustomPending(
      id,
      () =>
        updateDoc(doc(db, CUSTOM_COLLECTION, id), {
          status: newStatus,
          updatedAt: serverTimestamp(),
        }),
      'Could not update that item. Try again or check your connection.'
    );
  }

  async function removeCustomItem(id) {
    if (resetting) return;

    if (!firebaseConfigured) {
      setCustomItems((previous) =>
        previous.filter((entry) => entry.id !== id)
      );
      return;
    }

    await withCustomPending(
      id,
      () => deleteDoc(doc(db, CUSTOM_COLLECTION, id)),
      'Could not remove that item. Try again or check your connection.'
    );
  }

  function toggleFilter(type) {
    setFilter((current) => (current === type ? 'all' : type));
  }

  // Set or clear an item's stock status.
  async function chooseStatus(itemId, choice) {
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
          label: ITEM_LABELS[itemId] || itemId,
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
        // Every status doc (including any left from removed items)
        // plus every added item under Misc.
        const refs = [
          ...Object.keys(statuses).map((id) => doc(db, COLLECTION_NAME, id)),
          ...customItems.map((item) => doc(db, CUSTOM_COLLECTION, item.id)),
        ];

        // Delete in small Firestore batches.
        for (let i = 0; i < refs.length; i += 400) {
          const batch = writeBatch(db);

          refs.slice(i, i + 400).forEach((ref) => batch.delete(ref));

          await batch.commit();
        }
      } else {
        setStatuses({});
        setCustomItems([]);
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
          <div className="brand">
            <img
              className="logo-mark"
              src={wingsLogo}
              alt="Wings Arena"
              width="52"
              height="52"
            />

            <div className="brand-text">
              <strong>
                THE 86 LIST<span className="title-period"></span>
              </strong>
              <span>WINGS ARENA · FRONT DESK</span>
            </div>
          </div>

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
              type="search"
              placeholder="Search items…"
              aria-label="Search inventory"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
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
            disabled={
              (markedCount === 0 && customItems.length === 0) ||
              !ready ||
              resetting
            }
            onClick={() => setShowReset(true)}
          >
            <RotateCcw size={17} />
            Reset All
          </button>
        </div>

        {/* QUICK-GLANCE ORDER LIST */}
        {ready && <OrderSummary out={orderList.out} low={orderList.low} />}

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
            <p>Try another search or clear the filter.</p>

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
          <>
            {noListMatches && (
              <p className="search-miss" role="status">
                <Search size={16} />
                <span>
                  Nothing on the list matches “{search.trim()}”. You can add
                  it under <strong>Misc.</strong>
                </span>
              </p>
            )}

            <div className="categories-grid">
              {columns.map((column, i) => (
                <div className="category-column" key={i}>
                  {column.map(({ category, index }) =>
                    renderCategory(category, index)
                  )}
                </div>
              ))}
            </div>
          </>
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
            )
          </span>
        </footer>
      </main>

      {showReset && (
        <ConfirmReset
          count={markedCount}
          customCount={customItems.length}
          busy={resetting}
          onConfirm={resetAll}
          onCancel={() => setShowReset(false)}
        />
      )}
    </div>
  );
}
