import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { TrialScreen } from './trial-screen';

declare global {
  interface Window {
    Telegram?: { WebApp?: { initData: string; ready(): void } };
  }
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing root element.');
}

const webApp = window.Telegram?.WebApp;
const initData = webApp?.initData;
const client = new QueryClient();

createRoot(root).render(
  <QueryClientProvider client={client}>
    <main>
      <h1>Подписка Graphite</h1>
      {initData ? <TrialScreen initData={initData} /> : <p>Откройте Graphite через кнопку бота в Telegram.</p>}
    </main>
  </QueryClientProvider>,
);
webApp?.ready();
