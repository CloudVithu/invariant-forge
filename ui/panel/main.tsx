import { createRoot } from 'react-dom/client';
import { followHostTheme } from '../lib/theme';
import '../shared/base.css';
import './panel.css';
import { Panel } from './Panel';

void followHostTheme();
createRoot(document.getElementById('root')!).render(<Panel />);
