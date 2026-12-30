import { useCallback, useEffect, useState } from 'react';
import { Cpu, Film, Layers } from 'lucide-react';
import ErrorBoundary from './ErrorBoundary';
import FilmsPage from './v4/FilmsPage';
import ModelsPage from './v4/ModelsPage';
import { apiJson } from './v4/api';

const TABS = [
  { id: 'films', label: 'Films', icon: Film },
  { id: 'models', label: 'Models', icon: Layers },
];

export default function App() {
  const [tab, setTab] = useState('films');
  const [state, setState] = useState(null);
  const [stateError, setStateError] = useState(null);
  const [projects, setProjects] = useState([]);

  const refreshState = useCallback(async () => {
    try {
      const data = await apiJson('/api/v4/state');
      setState(data);
      setStateError(null);
      return data;
    } catch (error) {
      setStateError(error.message);
      return null;
    }
  }, []);

  const reloadProjects = useCallback(async () => {
    try {
      const data = await apiJson('/api/v4/projects');
      setProjects(data.projects || []);
      return data.projects || [];
    } catch (error) {
      setStateError(error.message);
      return [];
    }
  }, []);

  useEffect(() => {
    refreshState();
    reloadProjects();
    const timer = setInterval(refreshState, 2000);
    return () => clearInterval(timer);
  }, [refreshState, reloadProjects]);

  const runtime = state?.runtime;
  const engine = state?.engine;
  const engineTone = engine?.running ? 'ok' : runtime?.installed ? (runtime.verified ? 'idle' : 'warn') : 'muted';
  const engineText = engine?.running
    ? `Engine running · ${runtime?.backend === 'cuda' ? 'CUDA' : 'ROCm'} ready`
    : runtime?.installed
      ? (runtime.verified ? 'Engine ready (starts on demand)' : 'Engine installed · GPU unverified')
      : 'Engine not installed';

  return (
    <ErrorBoundary>
      <div className="app-shell">
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark"><Cpu size={18} /></div>
            <div>
              <strong>Content Engine</strong>
              <span>Local realism film studio</span>
            </div>
          </div>
          <nav className="tabs" aria-label="Primary navigation">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button key={id} className={`tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)} aria-current={tab === id ? 'page' : undefined}>
                <Icon size={16} /> {label}
              </button>
            ))}
          </nav>
          <button className={`engine-pill ${engineTone}`} onClick={() => setTab('models')} title="Open Models & Engine">
            <span className="dot" /> {engineText}
          </button>
        </header>
        {stateError ? (
          <div className="banner error global-banner" role="alert">
            <span>The local Content Engine service is unreachable: {stateError}</span>
          </div>
        ) : null}
        <main className="app-main">
          {tab === 'films' ? (
            <FilmsPage state={state} projects={projects} reloadProjects={reloadProjects} refreshState={refreshState} onOpenModels={() => setTab('models')} />
          ) : (
            <ModelsPage state={state} refreshState={refreshState} />
          )}
        </main>
      </div>
    </ErrorBoundary>
  );
}
