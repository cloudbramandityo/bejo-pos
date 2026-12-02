export type CloudWriteOutcome = {
  serverSaved: boolean;
  queuedForRetry: boolean;
  error?: string;
};

export type WriteOutcome = CloudWriteOutcome & { deviceSaved: boolean };

export class CloudWriteFailure extends Error {
  readonly queuedForRetry: boolean;

  constructor(error: unknown, queuedForRetry = false) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = 'CloudWriteFailure';
    this.queuedForRetry = queuedForRetry || (typeof error === 'object' && error !== null &&
      'queuedForRetry' in error && error.queuedForRetry === true);
  }
}

export async function observeCloudWrite<T>(
  operation: () => Promise<T>,
  report: (outcome: CloudWriteOutcome, error?: CloudWriteFailure) => void
): Promise<T> {
  try {
    const result = await operation();
    report({ serverSaved: true, queuedForRetry: false });
    return result;
  } catch (error) {
    const failure = error instanceof CloudWriteFailure ? error : new CloudWriteFailure(error);
    report({ serverSaved: false, queuedForRetry: failure.queuedForRetry, error: failure.message }, failure);
    throw failure;
  }
}

export function cloudWriteWarning(outcome: CloudWriteOutcome): string {
  return outcome.queuedForRetry
    ? 'Perubahan belum terkirim ke server dan akan dicoba lagi otomatis.'
    : `Perubahan belum terkirim ke server. Alasan: ${outcome.error || 'tidak ada jawaban.'}`;
}
