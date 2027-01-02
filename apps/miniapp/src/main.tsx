import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { TrialScreen } from './trial-screen';
import { syncTheme, type TelegramWebApp } from './theme';
import './styles.css';

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing root element.');
}

const webApp = window.Telegram?.WebApp;
const initData = webApp?.initData;
syncTheme(webApp);
onlineManager.setOnline(navigator.onLine);
const client = new QueryClient({ defaultOptions: { queries: {
  refetchOnWindowFocus: false, refetchOnReconnect: false,
} } });

createRoot(root).render(
  <QueryClientProvider client={client}>
    <main className="miniapp-shell mx-auto max-w-page">
      <h1 className="m-0 mb-4 text-2xl font-bold tracking-tight">Подписка Graphite</h1>
      {initData ? <TrialScreen initData={initData} /> : <p>Откройте Graphite через кнопку бота в Telegram.</p>}
    </main>
  </QueryClientProvider>,
);
webApp?.ready();
