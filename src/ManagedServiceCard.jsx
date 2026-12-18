import { LoaderCircle } from 'lucide-react';

export default function ManagedServiceCard({
  kind, title, description, model, runtime, installation, installed,
  anyInstallerActive, runtimeBusy, saveBusy, onInstall, onCancel, onControl,
  requirements, legal,
}) {
  const active = Boolean(installation?.active);
  const available = Boolean(installed || runtime?.installation?.available);
  return <article className="provider-setup-card local-provider-card" data-managed-service={kind}>
    <div className="provider-setup-title"><div><h3>{title}</h3><p>{description}</p></div><span className={available ? 'configured' : ''}>{available ? 'Installed' : 'Not installed'}</span></div>
    <div className="local-runtime-controls">
      <div className="local-installer" aria-live="polite">
        <div className="local-installer-heading"><div><strong>{model}</strong><span>{installation?.stage || (available ? 'Installed · verification available' : 'Not installed')}</span></div><span>{installation?.percent || 0}%</span></div>
        <progress max="100" value={installation?.percent || 0} aria-label={`${title} installation progress`} />
        <p>{installation?.message || `Install ${model} in Content Engine’s isolated local-services folder.`}</p>
        {active && installation?.receivedBytes > 0 && <small>{((installation.receivedBytes || 0) / 1024 ** 3).toFixed(2)} GiB received · verified downloads resume after cancellation</small>}
        <div className="local-runtime-actions">
          <button className="secondary-button" disabled={anyInstallerActive || runtimeBusy || saveBusy} onClick={onInstall}>{active ? <LoaderCircle className="spin" size={15} /> : null}{active ? 'Installing…' : available ? `Verify ${model}` : `Install ${model}`}</button>
          {active && <button className="secondary-button installer-cancel" disabled={installation?.status === 'cancelling'} onClick={onCancel}>{installation?.status === 'cancelling' ? 'Cancelling…' : 'Cancel installation'}</button>}
        </div>
        <small>{requirements}</small>
      </div>
      <div className={`local-runtime-status ${runtime?.running ? 'running' : ''}`}>
        <strong>{runtime?.starting ? `Starting ${model}…` : runtime?.running ? runtime.external ? `External ${model} service detected` : `${model} running locally` : `${model} stopped`}</strong>
        <span>{runtime?.running ? 'Ready for automatic production use.' : available ? 'Starts automatically when a production needs it.' : 'Complete one-click setup to enable this provider.'}</span>
      </div>
      <div className="local-runtime-actions">
        <button className="secondary-button" disabled={!available || anyInstallerActive || runtimeBusy || saveBusy} onClick={() => onControl('start')}>{runtimeBusy ? <LoaderCircle className="spin" size={15} /> : null}{runtimeBusy ? 'Starting…' : `Start ${model}`}</button>
        {runtime?.managed && runtime.running && <button className="secondary-button" disabled={anyInstallerActive || runtimeBusy} onClick={() => onControl('stop')}>Stop {model}</button>}
      </div>
      <small>External services are detected but never stopped by Content Engine. Closing the app stops only services it launched.</small>
      <small>{legal}</small>
    </div>
  </article>;
}
