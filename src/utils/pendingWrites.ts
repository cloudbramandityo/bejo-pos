import { toStoredDocId } from './appRecordId';

export interface PendingWrite {
  id: string;
  collection: string;
  docId: string;
  action: 'CREATE' | 'UPDATE' | 'DELETE';
  data?: Record<string, unknown>;
  timestamp: number;
  rejectedReason?: string;
}

type QueueStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function readPendingWrites(storage: QueueStorage, key: string): PendingWrite[] {
  const raw = storage.getItem(key);
  if (raw === null) return [];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || !value.every((entry) =>
    entry && typeof entry === 'object' &&
    typeof entry.id === 'string' && typeof entry.collection === 'string' &&
    typeof entry.docId === 'string' &&
    ['CREATE', 'UPDATE', 'DELETE'].includes(entry.action) &&
    (entry.action === 'DELETE' || (entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data))) &&
    typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
  )) {
    throw new Error('Antrean tersimpan tidak terbaca. Data lama dipertahankan; jangan hapus data perangkat ini.');
  }
  return value;
}

export function persistPendingWrites(storage: QueueStorage, key: string, entries: PendingWrite[]): void {
  storage.setItem(key, JSON.stringify(entries));
}

export function planPendingWrite(
  entries: PendingWrite[],
  incoming: PendingWrite,
  limit: number
): PendingWrite[] {
  const index = entries.findIndex((entry) =>
    entry.collection === incoming.collection && entry.docId === incoming.docId
  );
  if (index >= 0) {
    // Id baru melindungi pembaruan yang masuk ketika salinan sebelumnya sedang dikirim.
    const action = entries[index].action === 'CREATE' && incoming.action === 'UPDATE'
      ? 'CREATE' : incoming.action;
    return entries.map((entry, i) => i === index ? { ...incoming, action } : entry);
  }
  if (entries.length >= limit) {
    throw new Error('Antrean kirim penuh. Data lama tetap disimpan, tetapi perubahan baru belum masuk antrean.');
  }
  return [...entries, incoming];
}

export function projectPendingCollection(
  collection: string,
  items: Record<string, unknown>[],
  entries: PendingWrite[]
): Record<string, unknown>[] {
  const records = new Map(items.map((item) => [toStoredDocId(String(item.id)), item]));
  for (const entry of entries) {
    if (entry.collection !== collection) continue;
    const key = toStoredDocId(entry.docId);
    if (entry.action === 'DELETE') {
      records.delete(key);
    } else if (entry.data) {
      const previous = records.get(key);
      records.set(key, {
        ...previous, ...entry.data,
        id: entry.data.id ?? previous?.id ?? entry.docId,
      });
    }
  }
  return Array.from(records.values());
}

export function projectPendingRecord(
  collection: string,
  docId: string,
  item: Record<string, unknown> | null,
  entries: PendingWrite[]
): Record<string, unknown> | null {
  const matching = entries.filter((entry) =>
    entry.collection === collection && toStoredDocId(entry.docId) === toStoredDocId(docId));
  let projected = item;
  for (const entry of matching) {
    if (entry.action === 'DELETE') {
      projected = null;
    } else if (entry.data) {
      projected = { ...projected, ...entry.data, id: entry.data.id ?? projected?.id ?? docId };
    }
  }
  return projected;
}
