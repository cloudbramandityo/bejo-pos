import { Component, Suspense, type ReactNode, type ErrorInfo } from 'react';

export class ScreenLoadingBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  declare readonly props: { children: ReactNode };
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Screen] Layar gagal dimuat:', error, info);
  }

  render() {
    if (this.state.failed) {
      return (
        <div role="alert" className="p-6 text-sm text-slate-900">
          <p>Layar belum dapat dibuka. Muat ulang setelah koneksi pulih; isian yang belum disimpan akan hilang.</p>
          <button type="button" className="mt-3 rounded-lg bg-slate-900 px-4 py-2 text-white" onClick={() => window.location.reload()}>
            Muat ulang aplikasi
          </button>
        </div>
      );
    }
    return <Suspense fallback={<p role="status" className="p-6 text-sm text-slate-600">Menyiapkan layar...</p>}>{this.props.children}</Suspense>;
  }
}
