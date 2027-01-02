import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';

export { App };

const rootEl =
  typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) {
  const root = createRoot(rootEl);
  const drafts = window.tinyBunny?.drafts;
  if (drafts) {
    void drafts.load().then(
      (entries) => root.render(<App initialDrafts={entries} />),
      () => root.render(<App />),
    );
  } else root.render(<App />);
}
