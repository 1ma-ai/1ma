export interface LimitedItems<Item> {
  items: readonly Item[];
  hiddenCount: number;
}

/**
 * At most `limit` items, in their order. Items `keepVisible` holds out (the
 * open thread, one that is working or needs attention) take rows first and
 * the earliest others fill the rest; held items beyond the limit all stay.
 * A limit of 0 keeps everything.
 */
export function limitItems<Item>(
  items: readonly Item[],
  limit: number,
  keepVisible: (item: Item) => boolean,
): LimitedItems<Item> {
  if (limit <= 0 || items.length <= limit) return { items, hiddenCount: 0 };
  const held = items.map((item) => keepVisible(item));
  let free = limit - held.filter(Boolean).length;
  const visible = items.filter((_, index) => {
    if (held[index]) return true;
    if (free <= 0) return false;
    free -= 1;
    return true;
  });
  return {
    items: visible.length === items.length ? items : visible,
    hiddenCount: items.length - visible.length,
  };
}
