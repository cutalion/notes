export function foldedBlocks(storageKey: string) {
  try {
    return new Set<string>(JSON.parse(localStorage.getItem(storageKey) ?? '[]'));
  } catch {
    return new Set<string>();
  }
}

export function rememberBlockFold(storageKey: string, key: string, folded: boolean) {
  const all = foldedBlocks(storageKey);
  if (all.has(key) === folded) return;
  if (folded) all.add(key);
  else all.delete(key);
  try {
    if (all.size) localStorage.setItem(storageKey, JSON.stringify([...all]));
    else localStorage.removeItem(storageKey);
  } catch {
    // Folds still work for this visit if storage is full or unavailable.
  }
}

// A change to the source gives a block a fresh set of folds.
export function blockKey(source: string) {
  let hash = 5381;
  for (let index = 0; index < source.length; index += 1) hash = ((hash * 33) ^ source.charCodeAt(index)) >>> 0;
  return hash.toString(36);
}
