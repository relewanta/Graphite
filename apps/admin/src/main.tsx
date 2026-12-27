import { createRoot } from 'react-dom/client';

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing root element.');
}

createRoot(root).render(
  <main>
    <h1>Администрирование Graphite</h1>
  </main>,
);
