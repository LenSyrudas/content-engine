import { useEffect, useState } from 'react';
import { Check, KeyRound, LoaderCircle, Save, ShieldCheck } from 'lucide-react';
import ManagedServiceCard from './ManagedServiceCard';

const PROVIDERS = [
  {
    id: 'llm', name: 'Cloud AI writing', description: 'Connected screenplay and creative-direction handoffs.',
    key: 'CONTENT_MACHINE_LLM_API_KEY', base: 'CONTENT_MACHINE_LLM_BASE_URL', model: 'CONTENT_MACHINE_LLM_MODEL',
  },
  {
    id: 'image', name: 'Cloud AI image content', description: 'OpenAI-compatible photographic or illustrated keyframes.',
    key: 'CONTENT_MACHINE_IMAGE_API_KEY', base: 'CONTENT_MACHINE_IMAGE_BASE_URL', model: 'CONTENT_MACHINE_IMAGE_MODEL',
  },
  {
    id: 'video', name: 'Runway AI video', description: 'Runway image-to-video or text-to-video generation for each shot.',
    key: 'CONTENT_ENGINE_VIDEO_API_KEY', base: 'CONTENT_ENGINE_VIDEO_BASE_URL', model: 'CONTENT_ENGINE_VIDEO_MODEL', cost: true,
  },
  {
    id: 'audio', name: 'Cloud AI narration', description: 'Generated speech, time-conformed to the approved screenplay.',
    key: 'CONTENT_ENGINE_AUDIO_API_KEY', base: 'CONTENT_ENGINE_AUDIO_BASE_URL', model: 'CONTENT_ENGINE_AUDIO_MODEL',
  },
];

export default function ProviderStudio({ onSaved }) {
  const [settings, setSettings] = useState({});
  const [configured, setConfigured] = useState({});
  const [workflows, setWorkflows] = useState({ image: false, video: false });
  const [workflowFiles, setWorkflowFiles] = useState({});
  const [secrets, setSecrets] = useState({});
  const [clearKeys, setClearKeys] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [localComfy, setLocalComfy] = useState(null);
  const [localComfyInstall, setLocalComfyInstall] = useState(null);
  const [localVideoInstall, setLocalVideoInstall] = useState(null);
  const [selectedVideoModel, setSelectedVideoModel] = useState('ltx2b');
  const [localOllama, setLocalOllama] = useState(null);
  const [localOllamaInstall, setLocalOllamaInstall] = useState(null);
  const [localKokoro, setLocalKokoro] = useState(null);
  const [localKokoroInstall, setLocalKokoroInstall] = useState(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  function applyProviders(data) {
    setSettings(data.settings);
    setConfigured(data.configured);
    setWorkflows(data.workflows || { image: false, video: false });
    setLocalComfy(data.localComfy);
    setLocalComfyInstall(data.localComfyInstall);
    setLocalVideoInstall(data.localVideoInstall);
    setLocalOllama(data.localOllama);
    setLocalOllamaInstall(data.localOllamaInstall);
    setLocalKokoro(data.localKokoro);
    setLocalKokoroInstall(data.localKokoroInstall);
  }

  useEffect(() => {
    fetch('/api/content-engine/providers').then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Provider settings could not be loaded.');
      applyProviders(data);
      setLoaded(true);
    }).catch((caught) => setError(caught.message));
  }, []);

  const installerActive = Boolean(localComfyInstall?.active);
  const videoInstallerActive = Boolean(localVideoInstall?.active);
  const installations = { 'local-comfy': localComfyInstall, 'local-video': localVideoInstall, 'local-ollama': localOllamaInstall, 'local-kokoro': localKokoroInstall };
  const activeInstallerKind = Object.keys(installations).find((kind) => installations[kind]?.active) || null;
  const anyInstallerActive = Boolean(activeInstallerKind);
  useEffect(() => {
    if (!activeInstallerKind) return undefined;
    const timer = setInterval(async () => {
      try {
        const kind = activeInstallerKind;
        const response = await fetch(`/api/content-engine/${kind}/install`);
        const installation = await response.json();
        const setInstallation = { 'local-comfy': setLocalComfyInstall, 'local-video': setLocalVideoInstall, 'local-ollama': setLocalOllamaInstall, 'local-kokoro': setLocalKokoroInstall }[kind];
        setInstallation(installation);
        if (installation.active) return;
        const providerResponse = await fetch('/api/content-engine/providers');
        const data = await providerResponse.json();
        if (providerResponse.ok) {
          applyProviders(data);
          onSaved(data.engine);
        }
        if (installation.status === 'ready') setMessage(installation.message);
        else if (installation.status === 'cancelled') setMessage(installation.message);
        else setError(installation.message || 'The local AI installer stopped.');
      } catch (caught) {
        setError(caught.message);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [activeInstallerKind]);

  function update(key, value) {
    setSettings((current) => ({ ...current, [key]: value }));
  }

  function toggleClear(key) {
    setClearKeys((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key]);
  }

  async function selectWorkflow(kind, file) {
    if (!file) return;
    setError('');
    try {
      const workflow = JSON.parse(await file.text());
      if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow) || !Object.keys(workflow).length) throw new Error('Choose a non-empty ComfyUI API workflow JSON object.');
      setWorkflowFiles((current) => ({ ...current, [kind]: workflow }));
    } catch (caught) {
      setError(`${kind === 'image' ? 'Image' : 'Video'} workflow: ${caught.message}. Export with ComfyUI’s “Export (API)” option, not ordinary UI workflow JSON.`);
    }
  }

  async function save() {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const enteredSecrets = Object.fromEntries(Object.entries(secrets).filter(([, value]) => value.trim()));
      const response = await fetch('/api/content-engine/providers', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings, secrets: enteredSecrets, clearKeys, workflows: workflowFiles }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Provider settings could not be saved.');
      applyProviders(data);
      setWorkflowFiles({});
      setSecrets({});
      setClearKeys([]);
      setMessage('Provider settings saved. Managed local services start automatically when a production needs them.');
      onSaved(data.engine);
    } catch (caught) {
      setError(caught.message);
    } finally {
      setBusy(false);
    }
  }

  async function controlLocalComfy(action) {
    setRuntimeBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch(`/api/content-engine/local-comfy/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: action === 'start' ? JSON.stringify({ backend: settings.CONTENT_ENGINE_COMFY_DEVICE || 'directml' }) : undefined,
      });
      const data = await response.json();
      if (data.localComfy) setLocalComfy(data.localComfy);
      if (!response.ok) throw new Error(data.error || `Local ComfyUI could not ${action}.`);
      setSettings(data.settings);
      setConfigured(data.configured);
      setWorkflows(data.workflows || { image: false, video: false });
      onSaved(data.engine);
      setMessage(data.localComfy.external
        ? 'An external ComfyUI service is already running. Its launch device is controlled outside Content Engine.'
        : action === 'start' ? `Local ComfyUI is running on ${data.localComfy.runningBackend === 'directml' ? 'DirectML GPU' : 'CPU'}.` : 'Managed local ComfyUI stopped. External services are never stopped by Content Engine.');
    } catch (caught) {
      setError(caught.message);
    } finally {
      setRuntimeBusy(false);
    }
  }

  async function installLocalComfy() {
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/content-engine/local-comfy/install', { method: 'POST' });
      const installation = await response.json();
      if (!response.ok) throw new Error(installation.error || 'The DirectML installer could not start.');
      setLocalComfyInstall(installation);
      setMessage('Installation started. Keep Content Engine open while the runtime and model are prepared.');
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function cancelLocalComfyInstall() {
    try {
      const response = await fetch('/api/content-engine/local-comfy/install', { method: 'DELETE' });
      const installation = await response.json();
      setLocalComfyInstall(installation);
      setMessage(installation.message || '');
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function installLocalVideo() {
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/content-engine/local-video/install', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videoModel: selectedVideoModel }),
      });
      const installation = await response.json();
      if (!response.ok || installation.status === 'error') throw new Error(installation.error || installation.message || 'The video installer could not start.');
      setLocalVideoInstall(installation);
      setMessage(`${installation.model} installation started. Keep Content Engine open; model downloads can resume.`);
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function cancelLocalVideoInstall() {
    try {
      const response = await fetch('/api/content-engine/local-video/install', { method: 'DELETE' });
      const installation = await response.json();
      setLocalVideoInstall(installation);
      setMessage(installation.message || '');
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function installManagedService(kind) {
    setError('');
    setMessage('');
    try {
      const response = await fetch(`/api/content-engine/local-${kind}/install`, { method: 'POST' });
      const installation = await response.json();
      if (!response.ok || installation.status === 'error') throw new Error(installation.error || installation.message || `The ${kind} installer could not start.`);
      (kind === 'ollama' ? setLocalOllamaInstall : setLocalKokoroInstall)(installation);
      setMessage(`${kind === 'ollama' ? 'Ollama and Qwen3' : 'Kokoro narration'} setup started. Keep Content Engine open; verified downloads can be resumed safely.`);
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function cancelManagedService(kind) {
    try {
      const response = await fetch(`/api/content-engine/local-${kind}/install`, { method: 'DELETE' });
      const installation = await response.json();
      (kind === 'ollama' ? setLocalOllamaInstall : setLocalKokoroInstall)(installation);
      setMessage(installation.message || '');
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function controlManagedService(kind, action) {
    setRuntimeBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch(`/api/content-engine/local-${kind}/${action}`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `${kind} could not ${action}.`);
      applyProviders(data);
      onSaved(data.engine);
      const runtime = kind === 'ollama' ? data.localOllama : data.localKokoro;
      setMessage(runtime.external ? `An external ${kind} service is ready and will be left running.` : action === 'start' ? `${kind === 'ollama' ? 'Ollama writing' : 'Kokoro narration'} is running locally.` : `Managed ${kind} stopped.`);
    } catch (caught) {
      setError(caught.message);
    } finally {
      setRuntimeBusy(false);
    }
  }

  return (
    <section className="provider-studio" aria-label="AI content provider setup">
      <div className="provider-studio-heading">
        <div><span className="step-number">AI</span><h2>Generate original picture & sound</h2></div>
        <KeyRound size={19} />
      </div>
      <p className="provider-studio-intro">Connect only the services you want to use. Cloud and local generation are optional; original local motion design remains available without keys or external models.</p>
      <div className="provider-security-note"><ShieldCheck size={16} /><span>Credentials stay in this app’s local workspace and are never returned by the API. Cloud generation can incur charges; local generation uses your hardware and models.</span></div>
      <div className="provider-setup-grid">
        {PROVIDERS.map((provider) => <article className="provider-setup-card" key={provider.id}>
          <div className="provider-setup-title"><div><h3>{provider.name}</h3><p>{provider.description}</p></div><span className={configured[provider.id] ? 'configured' : ''}>{configured[provider.id] ? 'Ready' : 'Not configured'}</span></div>
          <label>API key<input type="password" autoComplete="off" spellCheck="false" value={secrets[provider.key] || ''} placeholder={configured[provider.id] ? 'Saved — enter a replacement' : 'Paste a provider API key'} onChange={(event) => setSecrets((current) => ({ ...current, [provider.key]: event.target.value }))} /></label>
          {configured[provider.id] && <label className="provider-clear-key"><input type="checkbox" checked={clearKeys.includes(provider.key)} onChange={() => toggleClear(provider.key)} /> Clear this saved credential</label>}
          <div className="provider-connection-fields">
            <label>Endpoint<input value={settings[provider.base] || ''} onChange={(event) => update(provider.base, event.target.value)} /></label>
            <label>Model<input value={settings[provider.model] || ''} onChange={(event) => update(provider.model, event.target.value)} /></label>
          </div>
          {provider.cost && <label>Optional estimated cost per generated second (USD)<input type="number" min="0" step="0.01" value={settings.CONTENT_ENGINE_VIDEO_COST_PER_SECOND || ''} onChange={(event) => update('CONTENT_ENGINE_VIDEO_COST_PER_SECOND', event.target.value)} placeholder="Used for estimates, not billing" /></label>}
        </article>)}
        <ManagedServiceCard
          kind="ollama" title="Local AI writing · zero subscription" description="All five agents use Qwen3 for original concepts, screenplays, shots, sound, and review."
          model="Ollama + Qwen3 8B" runtime={localOllama} installation={localOllamaInstall} installed={configured.ollama}
          anyInstallerActive={anyInstallerActive} runtimeBusy={runtimeBusy} saveBusy={busy}
          onInstall={() => installManagedService('ollama')} onCancel={() => cancelManagedService('ollama')} onControl={(action) => controlManagedService('ollama', action)}
          requirements="Requires internet, roughly 7 GB or more for the runtime and model, and sufficient RAM. The 1.5 GiB runtime archive is SHA-256 verified; Ollama verifies model layers. No administrator access or NVML changes are needed."
          legal="Ollama and Qwen licenses apply. Local generation avoids provider subscriptions but uses your hardware; review generated writing and model/output terms before client delivery."
        />
        <ManagedServiceCard
          kind="kokoro" title="Local AI narration · zero subscription" description="Neural WAV speech with the existing 13 voice choices, conformed to every approved shot."
          model="Kokoro 82M" runtime={localKokoro} installation={localKokoroInstall} installed={configured.kokoro}
          anyInstallerActive={anyInstallerActive} runtimeBusy={runtimeBusy} saveBusy={busy}
          onInstall={() => installManagedService('kokoro')} onCancel={() => cancelManagedService('kokoro')} onControl={(action) => controlManagedService('kokoro', action)}
          requirements="Installs an isolated Python environment and SHA-256-verified full-precision model and voice files. Setup finishes only after a real narration WAV is synthesized successfully."
          legal="Kokoro ONNX uses MIT; the Kokoro model uses Apache-2.0. Synthetic narration is disclosed. No cloning or training occurs; review voice, consent, and output-use requirements."
        />
        <article className="provider-setup-card local-provider-card">
          <div className="provider-setup-title"><div><h3>ComfyUI picture generation</h3><p>Local images and model-specific video workflows on your own hardware.</p></div><span className={configured.comfyImage || configured.comfyVideo ? 'configured' : ''}>{configured.comfyImage || configured.comfyVideo ? 'Ready' : 'Not configured'}</span></div>
          <div className="local-runtime-controls">
            <div className="local-installer" aria-live="polite">
              <div className="local-installer-heading"><div><strong>One-click local GPU setup</strong><span>{localComfyInstall?.status === 'idle' && localComfy?.installations?.directml?.available ? 'Installed · verification available' : localComfyInstall?.stage || 'Not installed'}</span></div><span>{localComfyInstall?.percent || 0}%</span></div>
              <progress max="100" value={localComfyInstall?.percent || 0} aria-label="DirectML installation progress" />
              <p>{localComfyInstall?.status === 'idle' && localComfy?.installations?.directml?.available ? 'A DirectML runtime and image checkpoint were detected. Run verification before starting local generation.' : localComfyInstall?.message || 'Install ComfyUI, DirectML, and a verified DreamShaper image checkpoint in an isolated app folder.'}</p>
              <div className="local-runtime-actions">
                <button className="secondary-button" disabled={anyInstallerActive || runtimeBusy || busy} onClick={installLocalComfy}>{installerActive ? <LoaderCircle className="spin" size={15} /> : null}{installerActive ? 'Installing…' : localComfy?.installations?.directml?.available ? 'Verify DirectML installation' : 'Install DirectML + model'}</button>
                {installerActive && <button className="secondary-button installer-cancel" disabled={localComfyInstall?.status === 'cancelling'} onClick={cancelLocalComfyInstall}>{localComfyInstall?.status === 'cancelling' ? 'Cancelling…' : 'Cancel installation'}</button>}
              </div>
              <small>This requires internet and several GB of downloads and disk space. No administrator access, NVIDIA drivers, or NVML changes are needed. ComfyUI and model licenses apply; you are responsible for model and output usage rights.</small>
            </div>
            <label>Local compute<select disabled={anyInstallerActive} value={settings.CONTENT_ENGINE_COMFY_DEVICE || 'directml'} onChange={(event) => update('CONTENT_ENGINE_COMFY_DEVICE', event.target.value)}><option value="directml">DirectML · GPU (default)</option><option value="cpu">CPU · compatibility fallback</option></select></label>
            <label>Local installation folder<input disabled={anyInstallerActive} value={settings.CONTENT_ENGINE_LOCAL_SERVICES_ROOT || ''} onChange={(event) => update('CONTENT_ENGINE_LOCAL_SERVICES_ROOT', event.target.value)} placeholder="Optional path to your local-services folder" /><small>Use a folder containing ComfyUI-DirectML / comfyui-directml-venv, or ComfyUI / comfyui-venv. Save after changing this path.</small></label>
            <div className={`local-runtime-status ${localComfy?.running ? 'running' : ''}`}><strong>{localComfy?.starting ? 'Starting ComfyUI…' : localComfy?.running ? localComfy.external ? 'External ComfyUI detected' : `ComfyUI running · ${localComfy.runningBackend === 'cuda' ? 'NVIDIA CUDA · Wan' : localComfy.runningBackend === 'directml' ? 'DirectML GPU' : 'CPU'}` : 'Local ComfyUI stopped'}</strong><span>{localComfy?.external ? 'The external service controls its own compute device.' : `DirectML: ${localComfy?.installations?.directml?.available ? 'installed' : 'not found'} · CPU: ${localComfy?.installations?.cpu?.available ? 'installed' : 'not found'}`}</span></div>
            <div className="local-runtime-actions"><button className="secondary-button" disabled={anyInstallerActive || runtimeBusy || busy} onClick={() => controlLocalComfy('start')}>{runtimeBusy ? <LoaderCircle className="spin" size={15} /> : null}{runtimeBusy ? 'Starting…' : `Start ${settings.CONTENT_ENGINE_COMFY_DEVICE === 'cpu' ? 'CPU' : 'DirectML'} ComfyUI`}</button>{localComfy?.managed && localComfy.running && <button className="secondary-button" disabled={anyInstallerActive || runtimeBusy} onClick={() => controlLocalComfy('stop')}>Stop local ComfyUI</button>}</div>
            <small>DirectML is the default and does not require NVML. Switching backends stops the managed service first. External ComfyUI services are left running.</small>
          </div>
          <label>ComfyUI endpoint<input value={settings.CONTENT_ENGINE_COMFY_BASE_URL || ''} onChange={(event) => update('CONTENT_ENGINE_COMFY_BASE_URL', event.target.value)} placeholder="http://127.0.0.1:8188" /></label>
          <label>Installed image checkpoint<input list="local-comfy-checkpoints" value={settings.CONTENT_ENGINE_COMFY_CHECKPOINT || ''} onChange={(event) => update('CONTENT_ENGINE_COMFY_CHECKPOINT', event.target.value)} placeholder="Exact .safetensors filename, or use an image workflow" /><datalist id="local-comfy-checkpoints">{localComfy?.checkpoints?.map((checkpoint) => <option value={checkpoint} key={checkpoint} />)}</datalist></label>
          <label>Image API workflow JSON<input type="file" accept=".json,application/json" onChange={async (event) => { const file = event.target.files[0]; try { await selectWorkflow('image', file); } finally { event.target.value = ''; } }} /><small>{workflowFiles.image ? 'New image workflow ready to save' : workflows.image ? 'Saved image API workflow' : 'Optional when a checkpoint is entered'}</small></label>
          <label>Video API workflow JSON<input type="file" accept=".json,application/json" onChange={async (event) => { const file = event.target.files[0]; try { await selectWorkflow('video', file); } finally { event.target.value = ''; } }} /><small>{workflowFiles.video ? 'New video workflow ready to save' : workflows.video ? 'Saved video API workflow · video ready' : 'Required for ComfyUI video'}</small></label>
          <p className="provider-estimate">Export workflows with ComfyUI’s <strong>Export (API)</strong> command. Video graphs are model-specific. Placeholders: <code>{'{{prompt}}'}</code>, <code>{'{{negative_prompt}}'}</code>, <code>{'{{width}}'}</code>, <code>{'{{height}}'}</code>, <code>{'{{frames}}'}</code>, <code>{'{{fps}}'}</code>, <code>{'{{seed}}'}</code>, <code>{'{{duration}}'}</code>, <code>{'{{filename_prefix}}'}</code>, <code>{'{{reference_image}}'}</code>.</p>
        </article>
        <article className="provider-setup-card local-provider-card">
          <div className="provider-setup-title"><div><h3>Install LTX AI video or Wan 2.2</h3><p>Generate moving shots from text or a start image. Install DirectML + model first for the shared ComfyUI runtime.</p></div><span className={localVideoInstall?.models?.[selectedVideoModel]?.installed ? 'configured' : ''}>{localVideoInstall?.models?.[selectedVideoModel]?.installed ? 'Installed' : 'Not installed'}</span></div>
          <div className="local-installer" aria-live="polite">
            <label>Model to install<select disabled={anyInstallerActive} value={selectedVideoModel} onChange={(event) => setSelectedVideoModel(event.target.value)}>
              {Object.entries(localVideoInstall?.models || {}).map(([id, model]) => <option value={id} key={id}>{model.label}{model.installed ? ' · installed' : ''}</option>)}
            </select><small>{selectedVideoModel === 'wan22' ? 'NVIDIA GPU required. 21.2 GiB for the model, UMT5 and VAE plus isolated CUDA packages. Allow 50 GiB free including the cache.' : selectedVideoModel === 'ltx13b' ? 'About 23.8 GiB including the shared T5 encoder. FP8 storage and FP32 compute.' : selectedVideoModel === 'ltx23' ? 'About 65.7 GiB (22B model + full Gemma-3 12B text-encoder snapshot). LTX-2.3 checkpoint downloads anonymously; the Gemma-3 encoder is a gated HuggingFace repo requiring an HF_TOKEN after a one-time "Agree and Access" click.' : selectedVideoModel === 'ltx25' ? 'About 36.0 GiB (22B INT8 model + INT8 Gemma-4 encoder + conv VAEs). Gated HuggingFace repo requires an HF_TOKEN after a one-time "Agree and Access" click.' : 'About 15.0 GiB including the T5 encoder.'}</small></label>
            <div className="local-installer-heading"><div><strong>{localVideoInstall?.models?.[selectedVideoModel]?.label || 'LTX Video'}</strong><span>{localVideoInstall?.stage || 'Not installed'}</span></div><span>{localVideoInstall?.percent || 0}%</span></div>
            <progress max="100" value={localVideoInstall?.percent || 0} aria-label="AI video installation progress" />
            <p>{localVideoInstall?.message || 'Install the verified LTX checkpoint and T5 text encoder into your existing DirectML runtime.'}</p>
            {(videoInstallerActive || localVideoInstall?.receivedBytes > 0) && <small>{((localVideoInstall?.receivedBytes || 0) / 1024 ** 3).toFixed(2)} GiB received of {((localVideoInstall?.totalBytes || ({ ltx23: 70563482344, ltx25: 38694140060, ltx13b: 25482121164, wan22: 22775459193 }[selectedVideoModel] || 16128574524)) / 1024 ** 3).toFixed(2)} GiB total · downloads resume after cancellation</small>}
            <div className="local-runtime-actions">
              <button className="secondary-button" disabled={anyInstallerActive || runtimeBusy || busy || !localComfy?.installations?.directml?.available} onClick={installLocalVideo}>{videoInstallerActive ? <LoaderCircle className="spin" size={15} /> : null}{videoInstallerActive ? 'Installing…' : `${localVideoInstall?.models?.[selectedVideoModel]?.installed ? 'Verify' : 'Install'} selected ${selectedVideoModel === 'wan22' ? 'Wan 2.2' : 'LTX'} model`}</button>
              {videoInstallerActive && <button className="secondary-button installer-cancel" disabled={localVideoInstall?.status === 'cancelling'} onClick={cancelLocalVideoInstall}>{localVideoInstall?.status === 'cancelling' ? 'Cancelling…' : 'Cancel installation'}</button>}
            </div>
            <small>Requires the DirectML runtime above, internet, and enough free disk for the downloads plus an installed copy. Installing one model retains the other. Every model is SHA-256 verified before installation.</small>
            {selectedVideoModel === 'wan22' ? <small>Wan 2.2 TI2V-5B · Apache 2.0. Choose Wan under Local video model after setup.</small> : selectedVideoModel === 'ltx25' ? <small>LTX-2.5 uses the LTX-2.x Community License — free for commercial and production use under $10M annual revenue (higher revenue requires a paid agreement). No weights are redistributed here; you accept Lightricks' license on HuggingFace before downloading.</small> : selectedVideoModel === 'ltx23' ? <small>LTX-2.3 uses the LTX-2 Community License — free for commercial and production use under $10M annual revenue (higher revenue requires a paid agreement). No weights are redistributed here; you accept Lightricks' license on HuggingFace before downloading.</small> : <small>LTX Video uses an Open RAIL-M license. Commercial use is subject to its restrictions, including machine-generated-content disclosure in bot-like contexts. Do not create non-consensual impersonation; you are responsible for lawful model use and generated outputs.</small>}
          </div>
        </article>
        <article className="provider-setup-card local-provider-card">
          <div className="provider-setup-title"><div><h3>Local neural narration</h3><p>Offline WAV synthesis through your Piper-compatible service and licensed voice models.</p></div><span className={configured.localVoice ? 'configured' : ''}>{configured.localVoice ? 'Ready' : 'Not configured'}</span></div>
          <label>Voice service endpoint<input value={settings.CONTENT_ENGINE_LOCAL_VOICE_BASE_URL || ''} onChange={(event) => update('CONTENT_ENGINE_LOCAL_VOICE_BASE_URL', event.target.value)} placeholder="http://127.0.0.1:5000" /></label>
          <label>Default voice model<input value={settings.CONTENT_ENGINE_LOCAL_VOICE_NAME || ''} onChange={(event) => update('CONTENT_ENGINE_LOCAL_VOICE_NAME', event.target.value)} placeholder="en_US-lessac-medium" /></label>
          <p className="provider-estimate">The service must accept POST <code>/synthesize</code> and return WAV audio. No voice cloning or model training is performed by Content Engine.</p>
        </article>
      </div>
      {error && <div className="provider-setup-message error">{error}</div>}
      {message && <div className="provider-setup-message success"><Check size={15} />{message}</div>}
      <button className="primary-button provider-save" disabled={!loaded || busy || anyInstallerActive} onClick={save}>{busy ? <LoaderCircle className="spin" size={16} /> : <Save size={16} />}{busy ? 'Saving securely…' : 'Save provider settings'}</button>
    </section>
  );
}
