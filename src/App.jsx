import { useEffect, useState } from 'react';
import ContentStudio from './ContentStudio';
import ErrorBoundary from './ErrorBoundary';

export default function App() {
  const [health, setHealth] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const check = () => fetch('/api/health')
      .then((response) => { if (!cancelled) setHealth(response.ok); })
      .catch(() => { if (!cancelled) setHealth(false); });
    check();
    const timer = setInterval(check, 30000);
    window.addEventListener('focus', check);
    return () => { cancelled = true; clearInterval(timer); window.removeEventListener('focus', check); };
  }, []);

  return <ErrorBoundary><ContentStudio health={health} /></ErrorBoundary>;
}