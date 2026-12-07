import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Workbench } from './Workbench.js';
import './style.css';

const element = document.getElementById('root');
if (!element) {
  throw new Error('Missing application root.');
}

createRoot(element).render(
  <StrictMode>
    <Workbench />
  </StrictMode>,
);
