import { useEffect, useState } from 'react';
import { Check, Palette, Plus, Upload } from 'lucide-react';

export default function AssetBrandStudio({ brandKitId, setBrandKitId, assetIds, setAssetIds, onAssetsChange }) {
  const [assets, setAssets] = useState([]);
  const [kits, setKits] = useState([]);
  const [error, setError] = useState('');
  const [rights, setRights] = useState(false);
  const [license, setLicense] = useState('Owned / licensed');
  const [provenance, setProvenance] = useState('User supplied');
  const [brand, setBrand] = useState({ name: '', colors: ['#10131d', '#d8a85c', '#536dfe'], intro: '', outro: '', cta: '', safeMarginPercent: 7, logoAssetId: '', fontAssetId: '' });

  async function load() {
    const [assetResponse, kitResponse] = await Promise.all([fetch('/api/studio/assets'), fetch('/api/studio/brand-kits')]);
    if (assetResponse.ok) setAssets(await assetResponse.json());
    if (kitResponse.ok) setKits(await kitResponse.json());
  }
  useEffect(() => { load().catch(() => {}); }, []);
  useEffect(() => { onAssetsChange?.(assets); }, [assets, onAssetsChange]);

  async function upload(kind, file) {
    if (!file || !rights) return setError('Choose a file and confirm your usage rights.');
    setError('');
    try {
      const response = await fetch('/api/studio/assets', { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': file.name, 'X-Asset-Kind': kind, 'X-License': license, 'X-Provenance': provenance, 'X-Rights-Confirmed': String(rights) }, body: file });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'The asset could not be uploaded.');
      await load();
      setAssetIds((current) => [...new Set([...current, data.id])]);
    } catch (caught) { setError(caught.message); }
  }

  async function saveKit(event) {
    event.preventDefault();
    setError('');
    try {
      const response = await fetch('/api/studio/brand-kits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(brand) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'The brand kit could not be saved.');
      setBrandKitId(data.id);
      setBrand((current) => ({ ...current, name: '' }));
      await load();
    } catch (caught) { setError(caught.message); }
  }

  return <section className="asset-brand-studio">
    <div className="section-heading"><div><Palette size={18} /><h2>Assets & brand system</h2></div><span>Local library · rights tracked</span></div>
    {error && <div className="error-banner">{error}</div>}
    <div className="brand-select-row"><label>Active brand kit<select value={brandKitId} onChange={(event) => setBrandKitId(event.target.value)}><option value="">No brand kit</option>{kits.map((kit) => <option value={kit.id} key={kit.id}>{kit.name}</option>)}</select></label><span>{assetIds.length} reference asset{assetIds.length === 1 ? '' : 's'} selected</span></div>
    <div className="asset-grid">{assets.map((asset) => <button className={`asset-card ${assetIds.includes(asset.id) ? 'selected' : ''}`} key={asset.id} onClick={() => setAssetIds((current) => current.includes(asset.id) ? current.filter((id) => id !== asset.id) : [...current, asset.id])}>{asset.kind === 'image' || asset.kind === 'logo' ? <img src={`/api/studio/assets/${asset.id}/file`} alt="" /> : <span className="asset-kind-icon">{asset.extension}</span>}<strong>{asset.name}</strong><small>{asset.kind} · {asset.license}</small>{assetIds.includes(asset.id) && <Check size={14} />}</button>)}</div>
    <div className="asset-upload-panel"><div className="asset-upload-inputs">{['image', 'footage', 'logo', 'font', 'audio'].map((kind) => <label className="audio-upload" key={kind}><Upload size={14} />{kind}<input type="file" onChange={async (event) => { const file = event.target.files[0]; try { await upload(kind, file); } finally { event.target.value = ''; } }} /></label>)}</div><div className="rights-fields"><label>License<input value={license} onChange={(event) => setLicense(event.target.value)} /></label><label>Source / provenance<input value={provenance} onChange={(event) => setProvenance(event.target.value)} /></label><label className="rights-confirm"><input type="checkbox" checked={rights} onChange={(event) => setRights(event.target.checked)} /> I have rights to use uploaded assets</label></div></div>
    <form className="brand-kit-form" onSubmit={saveKit}><h3>Create reusable brand kit</h3><div className="brand-form-grid"><label>Name<input required value={brand.name} onChange={(event) => setBrand({ ...brand, name: event.target.value })} /></label>{brand.colors.map((color, index) => <label key={index}>Color {index + 1}<input type="color" value={color} onChange={(event) => setBrand({ ...brand, colors: brand.colors.map((item, itemIndex) => itemIndex === index ? event.target.value : item) })} /></label>)}<label>Intro<input value={brand.intro} onChange={(event) => setBrand({ ...brand, intro: event.target.value })} /></label><label>Outro<input value={brand.outro} onChange={(event) => setBrand({ ...brand, outro: event.target.value })} /></label><label>CTA<input value={brand.cta} onChange={(event) => setBrand({ ...brand, cta: event.target.value })} /></label><label>Safe margin<input type="number" min="5" max="20" value={brand.safeMarginPercent} onChange={(event) => setBrand({ ...brand, safeMarginPercent: Number(event.target.value) })} /></label><label>Logo<select value={brand.logoAssetId} onChange={(event) => setBrand({ ...brand, logoAssetId: event.target.value })}><option value="">None</option>{assets.filter((asset) => asset.kind === 'logo' || asset.kind === 'image').map((asset) => <option value={asset.id} key={asset.id}>{asset.name}</option>)}</select></label><label>Custom font<select value={brand.fontAssetId} onChange={(event) => setBrand({ ...brand, fontAssetId: event.target.value })}><option value="">Studio default</option>{assets.filter((asset) => asset.kind === 'font').map((asset) => <option value={asset.id} key={asset.id}>{asset.name}</option>)}</select></label></div><button className="secondary-button" type="submit"><Plus size={14} /> Save brand kit</button></form>
  </section>;
}
