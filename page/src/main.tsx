import './jitless.ts';
import { createRoot } from 'react-dom/client';
import { Page } from './Page.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('the document has no root element');
createRoot(root).render(<Page />);
