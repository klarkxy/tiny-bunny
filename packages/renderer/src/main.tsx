import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';

export { App };

const rootEl =
  typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
