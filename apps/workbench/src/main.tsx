import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Workbench } from './Workbench.js';
import './style.css';

const element = document.getElementById('root');
if (!element) {
  throw new Error('Missing application root.');
}

if (new URLSearchParams(location.search).get('spike') === 'lod') {
  import('./lod/lab.js').catch((error: unknown) => {
    element.textContent = String(error);
  });
} else {
  createRoot(element).render(
    <StrictMode>
      <Workbench />
    </StrictMode>,
  );
}
