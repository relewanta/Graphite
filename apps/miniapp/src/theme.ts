type ColorScheme = 'light' | 'dark';
type TelegramEvent = 'themeChanged' | 'activated' | 'deactivated';

export interface TelegramWebApp {
  initData: string;
  platform?: string;
  openLink?(url: string): void;
  ready(): void;
  colorScheme?: ColorScheme;
  isActive?: boolean;
  onEvent?(event: TelegramEvent, listener: () => void): void;
  offEvent?(event: TelegramEvent, listener: () => void): void;
}

export function syncTheme(webApp: TelegramWebApp | undefined) {
  const system = window.matchMedia('(prefers-color-scheme: dark)');

  function updateTheme() {
    const telegramScheme = webApp?.initData ? webApp.colorScheme : undefined;
    document.documentElement.dataset.theme = telegramScheme ?? (system.matches ? 'dark' : 'light');
  }

  updateTheme();
  system.addEventListener('change', updateTheme);
  if (webApp?.initData) webApp.onEvent?.('themeChanged', updateTheme);
}
