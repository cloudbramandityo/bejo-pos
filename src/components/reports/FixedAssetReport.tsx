import React, { useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fixedAssetPurchaseReport, type FixedAsset } from '../../utils/fixedAssets';
import { formatRupiah } from '../../utils/formatters';

interface FixedAssetReportProps {
  assets: FixedAsset[];
  ready: boolean;
}

export function FixedAssetReport({ assets, ready }: FixedAssetReportProps) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const invalidRange = Boolean(from && to && from > to);
  const report = useMemo(() => fixedAssetPurchaseReport(assets, from, to), [assets, from, to]);

  return (
    <div className="mx-auto max-w-[1440px] space-y-5 px-4 py-6 sm:px-6">
      <div>
        <h2 className="text-xl font-black text-slate-900 tracking-tight">LAPORAN ASET</h2>
        <p className="mt-1 text-sm text-slate-600">
          Nilai pembelian dihitung dari jumlah dikali harga beli. Grafik tidak menghitung penyusutan.
        </p>
        <p className="mt-1 text-sm text-slate-600">Laporan ini tidak mengubah Total Aset Toko atau jurnal.</p>
      </div>
      <div className="flex flex-wrap items-end gap-3 rounded-2xl border border-slate-200 bg-white p-4">
        <label className="space-y-1 text-sm font-bold text-slate-700">
          <span className="block">Tanggal awal</span>
          <input type="date" value={from} onChange={(event) => setFrom(event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2" />
        </label>
        <label className="space-y-1 text-sm font-bold text-slate-700">
          <span className="block">Tanggal akhir</span>
          <input type="date" value={to} onChange={(event) => setTo(event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2" />
        </label>
        <button type="button" onClick={() => { setFrom(''); setTo(''); }} className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-bold text-slate-700">
          Semua tanggal
        </button>
        <p className="text-xs text-slate-500">Tanggal awal dan akhir ikut dihitung. Kosongkan untuk melihat semua tanggal.</p>
      </div>
      {invalidRange ? (
        <p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">Tanggal awal tidak boleh setelah tanggal akhir.</p>
      ) : !ready ? (
        <p role="status" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">Daftar aset belum tersedia. Periksa koneksi ke server.</p>
      ) : (
        <>
          {report.invalidDates > 0 && (
            <p role="alert" className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900">
              {report.invalidDates} aset tidak ditampilkan karena tanggal pembeliannya tidak terbaca.
            </p>
          )}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
            <h3 className="font-bold text-slate-900">Pertumbuhan nilai pembelian</h3>
            <p className="mt-1 text-sm text-slate-600">Jumlah pembelian berjalan dalam rentang yang dipilih: {formatRupiah(report.total)}</p>
            {report.points.length ? (
              <div className="mt-4 h-72" role="img" aria-label="Grafik nilai pembelian aset selama rentang yang dipilih">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={report.points} margin={{ top: 10, right: 20, bottom: 10, left: 10 }}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                    <YAxis width={100} tick={{ fontSize: 11 }} tickFormatter={(value: number) => formatRupiah(value)} />
                    <Tooltip formatter={(value: number) => formatRupiah(value)} labelFormatter={(label) => `Tanggal: ${label}`} />
                    <Line type="linear" dataKey="value" name="Nilai pembelian" stroke="#4f46e5" strokeWidth={2} dot />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            ) : <p className="mt-4 text-sm text-slate-500">Tidak ada pembelian aset pada rentang ini.</p>}
          </section>
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
            <h3 className="font-bold text-slate-900">Daftar Aset ({report.items.length})</h3>
            {report.items.length === 0 ? <p className="mt-3 text-sm text-slate-500">Tidak ada aset pada rentang ini.</p> : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[1000px] text-left text-sm">
                  <thead className="border-b border-slate-200 text-xs text-slate-600">
                    <tr>
                      <th className="p-2">Foto</th><th className="p-2">Kode / Nomor Seri</th><th className="p-2">Nama Aset</th>
                      <th className="p-2">Kategori</th><th className="p-2">Merek / Tipe</th><th className="p-2">Jumlah</th>
                      <th className="p-2">Harga Satuan</th><th className="p-2">Nilai Pembelian</th><th className="p-2">Tanggal Pembelian</th>
                      <th className="p-2">Kondisi</th><th className="p-2">Lokasi</th><th className="p-2">Catatan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.items.map((asset) => (
                      <tr key={asset.id} className="border-b border-slate-100 align-top">
                        <td className="p-2">{asset.photoDataUrl ? <img src={asset.photoDataUrl} alt={`Foto ${asset.name}`} className="h-14 w-14 rounded-lg object-cover" /> : '—'}</td>
                        <td className="p-2">{asset.code}</td><td className="p-2 font-bold">{asset.name}</td>
                        <td className="p-2">{asset.category}</td><td className="p-2">{asset.brand}</td><td className="p-2">{asset.quantity}</td>
                        <td className="p-2 whitespace-nowrap">{formatRupiah(asset.unitPrice)}</td>
                        <td className="p-2 whitespace-nowrap">{formatRupiah(asset.quantity * asset.unitPrice)}</td>
                        <td className="p-2 whitespace-nowrap">{asset.purchaseDate}</td><td className="p-2">{asset.condition}</td>
                        <td className="p-2">{asset.location}</td><td className="p-2 whitespace-pre-wrap">{asset.notes || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
