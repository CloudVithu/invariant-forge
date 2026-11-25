import { createRoot } from 'react-dom/client';
import { followHostTheme } from '../lib/theme';
import '../shared/base.css';
import './admin.css';
import { App } from './App';

void followHostTheme();
createRoot(document.getElementById('root')!).render(<App />);
