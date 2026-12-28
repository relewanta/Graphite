type ColorScheme = 'light' | 'dark';

export interface TelegramWebApp {
  initData: string;
  ready(): void;
  colorScheme?: ColorScheme;
  onEvent?(event: 'themeChanged', listener: () => void): void;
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
