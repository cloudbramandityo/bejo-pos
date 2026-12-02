import { useEffect, useState } from 'react';
import { cloudWriteWarning, type CloudWriteOutcome } from '../utils/writeOutcome';
import { readPendingWrites } from '../utils/pendingWrites';

type WriteWarning = CloudWriteOutcome & { path: string };

export function WriteWarningBanner() {
  const [warnings, setWarnings] = useState<WriteWarning[]>(() => {
    try {
      return readPendingWrites(localStorage, 'bejo_pos_outbox_queue_v1').map((entry) => ({
        path: `${entry.collection}/${entry.docId}`, serverSaved: false,
        queuedForRetry: !entry.rejectedReason, error: entry.rejectedReason,
      }));
    } catch (error) {
      console.error('[Antrean] Data tersimpan tidak terbaca:', error);
      return [{
        path: 'antrean', serverSaved: false, queuedForRetry: false,
        error: error instanceof Error ? error.message : String(error),
      }];
    }
  });
  useEffect(() => {
    const receive = (event: Event) => {
      if (event instanceof CustomEvent) {
        const outcome: WriteWarning = event.detail;
        setWarnings((previous) => {
          const others = previous.filter((item) => item.path !== outcome.path);
          return outcome.serverSaved ? others : [...others, outcome];
        });
      }
    };
    window.addEventListener('app:write-result', receive);
    return () => window.removeEventListener('app:write-result', receive);
  }, []);
  if (!warnings.length) return null;
  return (
    <div role="alert" className="no-print mx-3 mt-2 rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm text-amber-950">
      {warnings.map((warning) => <div key={warning.path} className="flex items-start justify-between gap-3">
        <div>
          <p className="font-bold">{cloudWriteWarning(warning)}</p>
          <p className="mt-1 text-xs">Berlaku untuk: {warning.path}</p>
          {!warning.queuedForRetry && (
            <p className="mt-1 text-xs">Jangan hapus data perangkat ini. Periksa alasannya sebelum mencoba menyimpan lagi.</p>
          )}
        </div>
        <button type="button" aria-label={`Tutup pemberitahuan ${warning.path}`} onClick={() => setWarnings((items) => items.filter((item) => item.path !== warning.path))}>Tutup</button>
      </div>)}
    </div>
  );
}
