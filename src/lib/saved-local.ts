// Small settings kept in the window's own storage. Ones saved before the app was called Bagman (under the old name's
// prefix) are moved to the new key the first time they're read; this file is the only place that knows the old prefix.
const OLD = "broke:";
const NEW = "bagman:";

export function readSaved(key: string): string | null {
  try {
    const v = localStorage.getItem(key);
    if (v !== null || !key.startsWith(NEW)) return v;
    const oldKey = OLD + key.slice(NEW.length);
    const old = localStorage.getItem(oldKey);
    if (old !== null) {
      localStorage.setItem(key, old);
      localStorage.removeItem(oldKey);
    }
    return old;
  } catch {
    return null;
  }
}
