import React, { useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, ImagePlus } from 'lucide-react';
import { formatRupiah } from '../utils/formatters';
import {
  FIXED_ASSET_CATEGORIES,
  FIXED_ASSET_CONDITIONS,
  FIXED_ASSET_PHOTO_MAX_BYTES,
  FIXED_ASSET_PHOTO_TYPES,
  describeFixedAssetErrors,
  validateFixedAssetInput,
  type FixedAsset,
  type FixedAssetInput,
} from '../utils/fixedAssets';
import { saveFixedAsset } from '../utils/fixedAssetClient';

const fieldClass = 'w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-indigo-500';
const labelClass = 'block space-y-1.5 text-xs font-bold text-slate-700';

function todayLocal(): string {
  const date = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function emptyForm() {
  return {
    code: '', name: '', category: '', brand: '', quantity: '', unitPrice: '',
    purchaseDate: todayLocal(), condition: '', location: '', notes: '',
  };
}

interface FixedAssetEntryProps {
  assets: FixedAsset[];
  ready: boolean;
}

export function FixedAssetEntry({ assets, ready }: FixedAssetEntryProps) {
  const [form, setForm] = useState(emptyForm);
  const [photo, setPhoto] = useState('');
  const [photoLoading, setPhotoLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ type: 'error' | 'success'; message: string } | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const photoRead = useRef(0);
  const savingRef = useRef(false);

  function setField<K extends keyof ReturnType<typeof emptyForm>>(key: K, value: string) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function handlePhoto(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    const currentRead = ++photoRead.current;
    setPhoto('');
    setPhotoLoading(false);
    setNotice(null);
    if (!file) return;
    if (!(FIXED_ASSET_PHOTO_TYPES as readonly string[]).includes(file.type) || file.size === 0 || file.size > FIXED_ASSET_PHOTO_MAX_BYTES) {
      event.target.value = '';
      setNotice({ type: 'error', message: 'Pilih foto JPG, PNG, atau WEBP dengan ukuran maksimal 2 MB.' });
      return;
    }
    setPhotoLoading(true);
    const reader = new FileReader();
    reader.onload = () => {
      if (currentRead !== photoRead.current) return;
      setPhotoLoading(false);
      if (typeof reader.result !== 'string') {
        setNotice({ type: 'error', message: 'Foto tidak dapat dibaca. Pilih foto lagi.' });
        return;
      }
      setPhoto(reader.result);
    };
    reader.onerror = () => {
      if (currentRead !== photoRead.current) return;
      setPhotoLoading(false);
      setNotice({ type: 'error', message: 'Foto tidak dapat dibaca. Pilih foto lagi.' });
    };
    reader.readAsDataURL(file);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingRef.current || photoLoading) return;
    const quantity = Number(form.quantity);
    const unitPrice = Number(form.unitPrice);
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice < 0 ||
        !form.code.trim() || !form.name.trim() || !form.brand.trim() || !form.location.trim()) {
      setNotice({ type: 'error', message: 'Periksa isian wajib, jumlah, dan harga beli.' });
      return;
    }
    const input: FixedAssetInput = {
      ...form,
      code: form.code.trim(),
      name: form.name.trim(),
      brand: form.brand.trim(),
      location: form.location.trim(),
      notes: form.notes.trim(),
      quantity,
      unitPrice,
      photoDataUrl: photo,
    };
    const validation = validateFixedAssetInput(input);
    if (!validation.ok) {
      setNotice({ type: 'error', message: describeFixedAssetErrors(validation.errors) });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    try {
      await saveFixedAsset(input);
      setForm(emptyForm());
      setPhoto('');
      if (photoInput.current) photoInput.current.value = '';
      setNotice({ type: 'success', message: 'Aset berhasil disimpan.' });
    } catch (error) {
      setNotice({ type: 'error', message: error instanceof Error ? error.message : 'Aset belum tersimpan. Coba lagi.' });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-black text-slate-900">Penambahan Aset</h3>
        <p className="mt-1 text-sm text-slate-600">Catat mesin dan peralatan toko. Catatan ini tidak mengubah nilai persediaan atau jurnal.</p>
      </div>
      {notice && (
        <div role={notice.type === 'error' ? 'alert' : 'status'} className={`flex gap-2 rounded-xl border p-3 text-sm ${notice.type === 'error' ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
          {notice.type === 'error' ? <AlertCircle className="h-5 w-5 shrink-0" /> : <CheckCircle2 className="h-5 w-5 shrink-0" />}
          <span>{notice.message}</span>
        </div>
      )}
      <form onSubmit={handleSubmit} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <fieldset disabled={saving} className="space-y-5 disabled:opacity-70">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={labelClass}>Kode / Nomor Seri Aset *
              <input required maxLength={200} className={fieldClass} value={form.code} onChange={(e) => setField('code', e.target.value)} />
            </label>
            <label className={labelClass}>Nama Aset / Mesin *
              <input required maxLength={200} className={fieldClass} placeholder="Contoh: Mesin Indoor Mimaki" value={form.name} onChange={(e) => setField('name', e.target.value)} />
            </label>
            <label className={labelClass}>Kategori Aset *
              <select required className={fieldClass} value={form.category} onChange={(e) => setField('category', e.target.value)}>
                <option value="">Pilih kategori</option>
                {FIXED_ASSET_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}
              </select>
            </label>
            <label className={labelClass}>Merek / Tipe *
              <input required maxLength={200} className={fieldClass} value={form.brand} onChange={(e) => setField('brand', e.target.value)} />
            </label>
            <label className={labelClass}>Jumlah / Qty *
              <input required type="number" min="1" step="1" className={fieldClass} value={form.quantity} onChange={(e) => setField('quantity', e.target.value)} />
            </label>
            <label className={labelClass}>Harga Beli Satuan (Rp) *
              <input required type="number" min="0" step="0.01" className={fieldClass} value={form.unitPrice} onChange={(e) => setField('unitPrice', e.target.value)} />
            </label>
            <label className={labelClass}>Tanggal Pembelian *
              <input required type="date" className={fieldClass} value={form.purchaseDate} onChange={(e) => setField('purchaseDate', e.target.value)} />
            </label>
            <label className={labelClass}>Kondisi Aset *
              <select required className={fieldClass} value={form.condition} onChange={(e) => setField('condition', e.target.value)}>
                <option value="">Pilih kondisi</option>
                {FIXED_ASSET_CONDITIONS.map((condition) => <option key={condition} value={condition}>{condition}</option>)}
              </select>
            </label>
            <label className={labelClass}>Lokasi Penempatan *
              <input required maxLength={200} className={fieldClass} placeholder="Contoh: Area Produksi" value={form.location} onChange={(e) => setField('location', e.target.value)} />
            </label>
            <label className={labelClass}>Foto Aset (opsional)
              <input ref={photoInput} type="file" accept="image/jpeg,image/png,image/webp" className={fieldClass} onChange={handlePhoto} />
              <span className="block font-normal text-slate-500">JPG, PNG, atau WEBP; maksimal 2 MB.</span>
            </label>
          </div>
          {photoLoading && <p className="text-sm text-slate-600">Menyiapkan foto...</p>}
          {photo && <img src={photo} alt="Pratinjau foto aset" className="h-40 max-w-full rounded-xl border border-slate-200 object-contain" />}
          {!photo && !photoLoading && <div className="flex items-center gap-2 text-xs text-slate-500"><ImagePlus className="h-4 w-4" /> Belum ada foto</div>}
          <label className={labelClass}>Catatan / Spesifikasi Tambahan (opsional)
            <textarea maxLength={2000} rows={3} className={fieldClass} value={form.notes} onChange={(e) => setField('notes', e.target.value)} />
          </label>
          <button type="submit" disabled={saving || photoLoading} className="rounded-xl bg-indigo-700 px-5 py-3 text-sm font-bold text-white hover:bg-indigo-800 disabled:cursor-not-allowed disabled:opacity-60">
            {saving ? 'Menyimpan...' : 'Simpan Aset'}
          </button>
        </fieldset>
      </form>
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-sm font-black text-slate-900">Daftar Aset</h3>
        {!ready ? <p className="mt-3 text-sm text-slate-500">Daftar aset belum tersedia. Periksa koneksi ke server.</p> : assets.length === 0 ? <p className="mt-3 text-sm text-slate-500">Belum ada aset yang tampil.</p> : (
          <ul className="mt-4 divide-y divide-slate-100">
            {assets.map((asset) => (
              <li key={asset.id} className="flex flex-wrap items-start gap-4 py-4">
                {asset.photoDataUrl && <img src={asset.photoDataUrl} alt={`Foto ${asset.name}`} className="h-16 w-16 rounded-lg object-cover" />}
                <div className="min-w-0 flex-1">
                  <p className="font-bold text-slate-900">{asset.name}</p>
                  <p className="text-sm text-slate-600">{asset.code} · {asset.category} · {asset.brand}</p>
                  <p className="text-sm text-slate-600">{asset.quantity} unit · {formatRupiah(asset.unitPrice)} / unit · {asset.purchaseDate}</p>
                  <p className="text-sm text-slate-600">{asset.condition} · {asset.location}</p>
                  {asset.notes && <p className="mt-1 whitespace-pre-wrap text-sm text-slate-600">{asset.notes}</p>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
