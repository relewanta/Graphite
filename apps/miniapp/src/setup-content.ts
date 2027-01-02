export type Platform = 'android' | 'ios' | 'macos' | 'windows';

export const platforms: Record<Platform, string> = {
  android: 'Android', ios: 'iOS', macos: 'macOS', windows: 'Windows',
};

interface SetupStep {
  icon: string;
  title: string;
  text: string;
  downloads?: { label: string; url: string | null }[];
  import?: true;
}

const importStep: SetupStep = {
  icon: '🔗', title: 'Добавьте подписку',
  text: 'Откройте Happ с подпиской Graphite или скопируйте ссылку и добавьте её в Happ из буфера обмена.',
  import: true,
};

const connectStep: SetupStep = {
  icon: '🔌', title: 'Подключитесь',
  text: 'Выберите сервер в Happ и нажмите кнопку подключения. Разрешите приложению настроить VPN, если устройство попросит.',
};

export const happ = {
  importPrefix: 'happ://add/',
  steps: {
    android: [
      { icon: '⬇', title: 'Установите Happ', text: 'Выберите Google Play или установку из APK.',
        downloads: [{ label: 'Google Play', url: null }, { label: 'Скачать APK', url: null }] },
      importStep, connectStep,
    ],
    ios: [
      { icon: '⬇', title: 'Установите Happ', text: 'Откройте App Store и установите Happ.',
        downloads: [{ label: 'App Store', url: null }] },
      { icon: '⬇', title: 'Установка через TestFlight', text: 'Если Happ уже установлен, переходите дальше. Для тестовой версии понадобится TestFlight.',
        downloads: [{ label: 'TestFlight', url: null }] },
      importStep, connectStep,
    ],
    macos: [
      { icon: '⬇', title: 'Установите Happ', text: 'Скачайте Happ для Mac и откройте приложение.',
        downloads: [{ label: 'Скачать для macOS', url: null }] },
      importStep, connectStep,
    ],
    windows: [
      { icon: '⬇', title: 'Скачайте Happ', text: 'Скачайте установщик для Windows.',
        downloads: [{ label: 'Скачать для Windows', url: null }] },
      { icon: '⚙', title: 'Запустите установщик', text: 'Откройте скачанный файл и завершите установку Happ.' },
      importStep, connectStep,
    ],
  } satisfies Record<Platform, SetupStep[]>,
};

export const onboardingStories = [
  { title: 'Получите доступ', text: 'Попробуйте Graphite или оформите подписку.' },
  { title: 'Установите Happ', text: 'Мастер настройки подскажет шаги для вашего устройства.' },
  { title: 'Подключитесь', text: 'Добавьте подписку Graphite в Happ и выберите сервер.' },
];
