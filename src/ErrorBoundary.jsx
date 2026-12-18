import { Component } from 'react';
import { CircleAlert, RotateCcw } from 'lucide-react';

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Studio render error:', error, info);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="error-boundary-fallback" role="alert">
        <CircleAlert size={30} />
        <h2>This studio view could not be displayed</h2>
        <p>{this.state.error.message || 'An unexpected render error occurred.'} Your productions and checkpoints are saved on disk.</p>
        <button className="primary-button" onClick={() => window.location.reload()}><RotateCcw size={16} /> Reload studio</button>
      </div>
    );
  }
}