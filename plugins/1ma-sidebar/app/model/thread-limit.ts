export interface LimitedItems<Item> {
  items: readonly Item[];
  hiddenCount: number;
}

/**
 * The first `limit` items, plus any later item `keepVisible` holds out (the
 * open thread, one that is working or needs attention), in their order. A
 * limit of 0 keeps everything.
 */
export function limitItems<Item>(
  items: readonly Item[],
  limit: number,
  keepVisible: (item: Item) => boolean,
): LimitedItems<Item> {
  if (limit <= 0 || items.length <= limit) return { items, hiddenCount: 0 };
  const visible = items.filter(
    (item, index) => index < limit || keepVisible(item),
  );
  return {
    items: visible.length === items.length ? items : visible,
    hiddenCount: items.length - visible.length,
  };
}
