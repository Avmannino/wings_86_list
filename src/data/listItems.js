/**
 * Items staff added to the list from the page with "Add to list".
 *
 * They're stored in the Firestore collection `wings86ListItems` as
 * { label, categoryId, sectionId } and merged into the fixed INVENTORY at
 * runtime — by the site and by the Monday summary (alerts/send-alerts.js).
 * Their Low / Out status is saved under the ID `user-<document id>`.
 */
import { INVENTORY } from './inventory.js';

export const LIST_ITEMS_COLLECTION = 'wings86ListItems';

export function listItemId(docId) {
  return `user-${docId}`;
}

// Every place an added item can go (one per category / sub-group).
export const LIST_DESTINATIONS = INVENTORY.flatMap((category) =>
  category.sections.map((section) => ({
    value: `${category.id}|${section.id}`,
    categoryId: category.id,
    sectionId: section.id,
    categoryTitle: category.title,
    label: section.title || category.title,
  }))
);

// The fixed inventory with staff-added items appended to their sub-group.
// An item whose sub-group no longer exists goes to its category's last one.
export function buildInventory(listItems = []) {
  if (listItems.length === 0) return INVENTORY;

  return INVENTORY.map((category) => {
    const mine = listItems.filter((item) => item.categoryId === category.id);
    if (mine.length === 0) return category;

    const sectionIds = new Set(category.sections.map((s) => s.id));
    const lastId = category.sections[category.sections.length - 1].id;

    const sections = category.sections.map((section) => {
      const extra = mine.filter((item) =>
        sectionIds.has(item.sectionId)
          ? item.sectionId === section.id
          : section.id === lastId
      );

      if (extra.length === 0) return section;

      return {
        ...section,
        items: [
          ...section.items,
          ...extra.map((item) => ({
            id: listItemId(item.id),
            label: item.label,
            note: 'Added by staff',
            icon: '📝',
            userAdded: true,
            listDocId: item.id,
          })),
        ],
      };
    });

    return {
      ...category,
      sections,
      items: sections.flatMap((section) => section.items),
    };
  });
}

// Every checkable entry (standalone items and flavors), in list order.
export function leafItems(inventory) {
  return inventory.flatMap((category) =>
    category.items.flatMap((item) => item.variants ?? [item])
  );
}
