import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { SubscriptionLink } from './subscription-link';
import { happ, platforms } from './setup-content';
import type { Platform } from './setup-content';
import { detectPlatform, happImportLink, savedSetup, saveSetup } from './setup-state';

function DeviceTransfer({ url }: { url: string }) {
  const [message, setMessage] = useState('');
  const qr = useQuery({ queryKey: ['setup-qr', url], queryFn: () => QRCode.toDataURL(url, { width: 256 }), gcTime: 0 });

  async function share() {
    try {
      if (navigator.share && (!navigator.canShare || navigator.canShare({ url }))) {
        await navigator.share({ url });
      } else {
        await navigator.clipboard.writeText(url);
        setMessage('Ссылка скопирована. Вставьте её в сообщение для другого устройства.');
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setMessage('Не удалось поделиться. Скопируйте ссылку и отправьте её вручную.');
    }
  }

  return <>
    {qr.data && <img src={qr.data} width={256} height={256} alt="QR-код ссылки подписки Graphite" />}
    {qr.isPending && <p role="status">Готовим QR-код…</p>}
    {qr.isError && <p role="status">QR-код недоступен. Можно отправить ссылку.</p>}
    <button type="button" onClick={() => void share()}>Поделиться</button>
    <p role="status">{message}</p>
    <SubscriptionLink url={url} />
  </>;
}

export default function SetupWizard({ subscription, canBuy, onBuy, onExit }: {
  subscription: string | null;
  canBuy: boolean;
  onBuy: () => void;
  onExit: () => void;
}) {
  const [initial] = useState(savedSetup);
  const [platform, setPlatform] = useState<Platform | null>(() => initial?.platform ??
    detectPlatform(window.Telegram?.WebApp?.platform, navigator.userAgent, navigator.maxTouchPoints));
  const [selecting, setSelecting] = useState(!platform);
  const [step, setStep] = useState<number | null>(initial?.step ?? null);
  const [store, setStore] = useState<{ label: string; url: string } | null>(null);
  const steps = platform ? happ.steps[platform] : [];
  const current = step === null ? null : steps[step];
  const importLink = subscription ? happImportLink(subscription) : null;

  function goTo(next: number) {
    if (!platform) return;
    setStep(next);
    saveSetup({ platform, step: next });
    setStore(null);
  }

  function exit() {
    saveSetup(null);
    onExit();
  }

  function openBrowser(url: string) {
    const webApp = window.Telegram?.WebApp;
    if (webApp?.openLink) webApp.openLink(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  }

  function offerAccess() {
    return canBuy
      ? <button type="button" onClick={onBuy}>Купить подписку</button>
      : <p>Ссылка появится после выдачи доступа.</p>;
  }

  if (selecting) {
    return (
      <section>
        <h1>Выберите устройство</h1>
        <ul>
          {(Object.keys(platforms) as Platform[]).map((id) => (
            <li key={id}><button type="button" onClick={() => {
              setPlatform(id);
              setStep(null);
              setSelecting(false);
              saveSetup(null);
            }}>{platforms[id]}</button></li>
          ))}
        </ul>
        <section>
          <h2>Установить на другом устройстве</h2>
          {subscription ? <DeviceTransfer key={subscription} url={subscription} /> : offerAccess()}
        </section>
        <button type="button" onClick={platform ? () => setSelecting(false) : exit}>Назад</button>
      </section>
    );
  }

  if (step === null || !current) {
    return (
      <section>
        <h1>Настройка на {platform && platforms[platform]}</h1>
        <p>Шагов: {steps.length}</p>
        <button type="button" onClick={() => goTo(0)}>Начать настройку</button>
        <button type="button" onClick={() => setSelecting(true)}>Сменить устройство</button>
        <button type="button" onClick={exit}>На главную</button>
      </section>
    );
  }

  return (
    <section key={step} aria-label="Шаг настройки">
      <p>{step + 1} из {steps.length}</p>
      <span aria-hidden="true">{current.icon}</span>
      <h1>{current.title}</h1>
      <p>{current.text}</p>
      {current.downloads?.map(({ label, url }) => (
        <button key={label} type="button" disabled={!url} onClick={() => url && setStore({ label, url })}>{label}</button>
      ))}
      {current.downloads?.some(({ url }) => !url) && <p>Ссылка на скачивание появится позже.</p>}
      {store && (
        <div>
          <p>После установки вернитесь в Graphite. Мастер откроется на этом шаге.</p>
          <button type="button" onClick={() => openBrowser(store.url)}>Перейти в {store.label}</button>
        </div>
      )}
      {current.import && (subscription ? (
        <>
          {importLink && <a href={importLink}>Добавить подписку</a>}
          {' '}
          {importLink && <button type="button" onClick={() => {
            const url = new URL('/open-happ.html', window.location.origin);
            url.hash = encodeURIComponent(subscription);
            openBrowser(url.href);
          }}>Открыть через браузер</button>}
          <SubscriptionLink key={subscription} url={subscription} copyLabel="Скопировать ссылку" />
        </>
      ) : offerAccess())}
      <button type="button" onClick={() => {
        if (step > 0) goTo(step - 1);
        else {
          setStep(null);
          saveSetup(null);
          setStore(null);
        }
      }}>Назад</button>
      <button type="button" onClick={() => step + 1 === steps.length ? exit() : goTo(step + 1)}>
        {step + 1 === steps.length ? 'Завершить' : 'Далее'}
      </button>
    </section>
  );
}
