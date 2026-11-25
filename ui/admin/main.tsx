import { createRoot } from 'react-dom/client';

/** Phase 1 placeholder entry point: proves the bundle and manifest resource wiring only. */
function App() {
  return <main><h1>Invariant Compliance Prover</h1><p>Interface arrives in a later phase.</p></main>;
}

createRoot(document.getElementById('root')!).render(<App />);
