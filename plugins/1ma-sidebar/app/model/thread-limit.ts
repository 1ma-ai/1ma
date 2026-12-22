export interface LimitedItems<Item> {
  items: readonly Item[];
  hiddenCount: number;
}

/**
 * The first `limit` items, and after them the open one when it is further
 * down. No other item may take a row out of turn: opening the list would then
 * put new rows between the ones already shown. A limit of 0 keeps everything.
 */
export function limitItems<Item>(
  items: readonly Item[],
  limit: number,
  isOpen: (item: Item) => boolean,
): LimitedItems<Item> {
  if (limit <= 0 || items.length <= limit) return { items, hiddenCount: 0 };
  const visible = items.filter((item, index) => index < limit || isOpen(item));
  return {
    items: visible.length === items.length ? items : visible,
    hiddenCount: items.length - visible.length,
  };
}
