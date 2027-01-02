import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BillingResult, MiniappStatus } from '@graphite/shared';
import { useTrial } from './use-trial';
import { completeOnboarding, MiniappError } from './trial-api';
import { MainAccess } from './main-access';
import { AccessOperations } from './access-operations';
import { miniappKeys } from './miniapp-refresh';
import { savedSetup } from './setup-state';

const Onboarding = lazy(() => import('./onboarding').then(({ Onboarding }) => ({ default: Onboarding })));
const SetupWizard = lazy(() => import('./setup-wizard'));
const Profile = lazy(() => import('./profile'));

import { dateFormat, gigabytes, priceFormat, purchaseName, trafficFormat } from './billing-display';

function OrderResult({ result }: { result: BillingResult }) {
  return (
    <div role="status">
      <p>{purchaseName(result)}. Счёт на {priceFormat.format(result.amountKopecks / 100)}.</p>
      {result.paymentConfirmed && <p>Оплата подтверждена.</p>}
      {result.fulfillment === 'issued' && <p>Покупка выдана.</p>}
      {result.fulfillment === 'pending' && <p>Ожидаем выдачу покупки.</p>}
      {(result.fulfillment === 'review' || (!result.paymentConfirmed && result.state === 'REVIEW')) &&
        <p>Счёт проверяет поддержка.</p>}
      {!result.paymentConfirmed && result.state !== 'REVIEW' && (
        <p>{result.expired ? 'Срок счёта истёк.' : result.state === 'CLOSED' ? 'Счёт закрыт.' : 'Счёт убран из оплаты.'}</p>
      )}
    </div>
  );
}

export function TrialScreen({ initData }: { initData: string }) {
  const { trial, activation, controls, active, expired, online, remaining, refresh, quota } = useTrial(initData);
  const client = useQueryClient();
  const [page, setPage] = useState<'home' | 'profile' | 'stories' | 'setup'>(() => savedSetup() ? 'setup' : 'home');
  const [onboardingClosed, setOnboardingClosed] = useState(false);
  const paymentSection = useRef<HTMLElement>(null);
  const [showPayment, setShowPayment] = useState(false);
  const [quantity, setQuantity] = useState(1);

  function openPayment() {
    setShowPayment(true);
    setPage('home');
  }

  useEffect(() => {
    if (!showPayment || page !== 'home' || !paymentSection.current) return;
    paymentSection.current.focus();
    paymentSection.current.scrollIntoView();
    setShowPayment(false);
  }, [page, showPayment]);

  const onboarding = useMutation<void, Error, boolean>({
    mutationFn: () => completeOnboarding(initData),
    onSuccess: async (_data, buy) => {
      const queryKey = miniappKeys(initData).status;
      await client.cancelQueries({ queryKey });
      client.setQueryData<MiniappStatus>(queryKey, (data) => data && { ...data, onboardingDone: true });
      setOnboardingClosed(true);
      if (buy) openPayment();
    },
  });
  const busy = !online || activation.isPending;
  const error = activation.error ?? (trial.data ? null : trial.error);
  const state = trial.data?.access;
  const rotating = state?.status === 'rotating' ||
    (controls.operation.data?.kind === 'rotate' && controls.operation.data.status === 'pending');
  const billing = trial.data?.billing;
  const white = trial.data?.white;
  const devices = billing?.devices;
  const offer = devices?.offers.find((item) => item.quantity === quantity) ?? devices?.offers[0];
  const order = remaining > 0 ? billing?.order : null;
  const result = billing?.result;
  const countdown = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;

  if (expired) return <p role="alert">Откройте Graphite заново из Telegram.</p>;
  if (!online && !trial.data) return <p role="status">Нет сети. Ожидаем подключения…</p>;
  if (trial.isPending) {
    return <p role="status">Загружаем данные…</p>;
  }

  const firstStories = trial.data?.onboardingDone === false && !onboardingClosed;
  if (firstStories || page !== 'home') {
    return (
      <Suspense fallback={<p role="status">Загружаем экран…</p>}>
        {(firstStories || page === 'stories') && <Onboarding
          pending={onboarding.isPending}
          error={onboarding.error instanceof Error ? onboarding.error.message : null}
          canBuy={!!billing}
          onClose={(buy) => {
            if (firstStories) onboarding.mutate(buy);
            else if (buy) openPayment();
            else setPage('profile');
          }} />}
        {!firstStories && page === 'setup' && <SetupWizard
          subscription={!rotating && active && state?.status === 'issued' ? state.subscriptionUrl : null}
          canBuy={!!billing && !rotating && (state?.status === 'available' || state?.status === 'expired' ||
            state?.status === 'failed' || (state?.status === 'issued' && !active))}
          onBuy={openPayment} onExit={() => setPage('home')} />}
        {!firstStories && page === 'profile' && <Profile
          initData={initData} onStories={() => setPage('stories')} onClose={() => setPage('home')} />}
      </Suspense>
    );
  }

  return (
    <>
      <h1 className="m-0 mb-4 text-2xl font-bold tracking-tight">Подписка Graphite</h1>
      <nav aria-label="Разделы Graphite">
        <button type="button" onClick={() => setPage('setup')}>Настроить VPN</button>
        <button type="button" onClick={() => setPage('profile')}>Профиль</button>
      </nav>
      {!online && <p role="status">Нет сети. Показаны последние загруженные данные.</p>}
      {online && error && <p role="alert">{error instanceof MiniappError ? error.message : "Не удалось обновить данные. Попробуйте ещё раз."}</p>}
      {!state && <button type="button" disabled={!online} onClick={() => void refresh()}>Повторить запрос</button>}
      {state && (
        <MainAccess access={rotating ? { status: 'rotating' } : state} busy={busy} onActivate={() => activation.mutate({ type: 'trial' })} />
      )}
      <AccessOperations controls={controls} active={active} rotating={rotating} online={online} refresh={refresh} />
      {white && (white.canBuy || white.status !== 'unissued') && (
        <section aria-label="Белые списки">
          <h2>Белые списки</h2>
          {white.status === 'unissued' && <p>Белый трафик — 0 ГБ.</p>}
          {quota && <p>Осталось {trafficFormat.format(quota.remainingBytes / gigabytes)} из {trafficFormat.format(quota.limitBytes / gigabytes)} ГБ</p>}
          {quota?.remainingBytes === 0 && <p>Белый трафик закончился.</p>}
          {white.status === 'updating' && <p role="status">Обновляем доступ к белым спискам…</p>}
          {white.canBuy && !order && (
            <ul>
              {white.packages.map(({ bytes, priceKopecks }) => <li key={bytes}>
                <button type="button" disabled={busy} onClick={() => activation.mutate({ type: 'white-package', bytes })}>
                  Купить {trafficFormat.format(bytes / gigabytes)} ГБ за {priceFormat.format(priceKopecks / 100)}
                </button>
              </li>)}
            </ul>
          )}
        </section>
      )}
      {devices && (devices.offers.length > 0 || state?.status === 'issued' || state?.status === 'updating' || devices.canReduce) && (
        <section aria-label="Устройства">
          <h2>Устройства</h2>
          {!active && !rotating && <p>Текущий лимит — {devices.limit}.</p>}
          {devices.updating && <p role="status">Обновляем лимит устройств…</p>}
          {devices.scheduled && (
            <p>Лимит снизится до {devices.scheduled.limit} с {dateFormat.format(new Date(devices.scheduled.startsAt))}.
              После сброса привязок обновите подписку на нужных устройствах.</p>
          )}
          {offer && !order && (
            <>
              <label>Дополнительные устройства{' '}
                <select value={offer.quantity} onChange={(event) => setQuantity(Number(event.target.value))}>
                  {devices.offers.map((item) => <option key={item.quantity} value={item.quantity}>{item.quantity}</option>)}
                </select>
              </label>
              <p>После покупки следующее продление — {priceFormat.format(offer.renewalKopecks / 100)}.</p>
              <button type="button" disabled={busy}
                onClick={() => activation.mutate({ type: 'buy-devices', quantity: offer.quantity })}>
                Докупить за {priceFormat.format(offer.amountKopecks / 100)}
              </button>
            </>
          )}
          {devices.canReduce && (
            <>
              <p>При снижении привязки основной подписки сбросятся. Обновите подписку на нужных устройствах.</p>
              {devices.requestedLimit !== null && <p>Запрошен лимит {devices.requestedLimit} со следующего продления.</p>}
              <form key={`${devices.nextLimit}:${devices.requestedLimit}`} onSubmit={(event) => {
                event.preventDefault();
                const limit = Number(new FormData(event.currentTarget).get('limit'));
                activation.mutate({ type: 'reduce-devices', limit });
              }}>
                <label>Лимит после продления{' '}
                  <select name="limit" defaultValue={devices.requestedLimit ?? devices.nextLimit - 1}>
                    {Array.from({ length: devices.nextLimit - 3 }, (_, index) => index + 3)
                      .map((limit) => <option key={limit} value={limit}>{limit}</option>)}
                  </select>
                </label>{' '}
                <button type="submit" disabled={busy}>Запланировать снижение</button>
              </form>
              {devices.requestedLimit !== null &&
                <button type="button" disabled={busy}
                  onClick={() => activation.mutate({ type: 'reduce-devices', limit: null })}>Отменить снижение</button>}
            </>
          )}
        </section>
      )}
      {billing && (
        <section tabIndex={-1} ref={paymentSection} aria-label="Оплата">
          <p>30 дней, лимит устройств — {devices?.renewalDevices ?? 3}, безлимитный трафик. {priceFormat.format(billing.priceKopecks / 100)}</p>
          {!order && (
            <button type="button" disabled={busy} onClick={() => activation.mutate({ type: 'renewal' })}>
              {state?.status === 'issued' || state?.status === 'expired' || state?.status === 'updating'
                ? 'Продлить подписку' : 'Купить подписку'}
            </button>
          )}
          {!order && result &&
            <OrderResult result={billing.order ? { ...result, expired: true } : result} />}
          {order && (
            <>
              <p>{purchaseName(order)}. Счёт на {priceFormat.format(order.amountKopecks / 100)}</p>
              {order.state === 'CREATING' && <p role="status">Создаём платёжную ссылку…</p>}
              <p>Счёт действует ещё <time dateTime={`PT${remaining}S`}>{countdown}</time>.</p>
              {(order.state === 'UNKNOWN' || order.state === 'REVIEW') &&
                <p role="status">Статус оплаты уточняется. Проверка продолжится автоматически.</p>}
              {order.state === 'WAITING' && (
                <p>Ожидаем оплату.</p>
              )}
              {online && order.url && (
                <a href={order.url} target="_blank" rel="noopener noreferrer">
                  {order.transactionPending ? 'Вернуться к оплате в том же браузере' : 'Оплатить через СБП'}
                </a>
              )}
              <p>
                <button type="button" disabled={busy} onClick={() => activation.mutate({ type: 'check', id: order.id })}>
                  Проверить оплату
                </button>
              </p>
              <p id="replacement-note">{order.kind === 'TRAFFIC_PACKAGE'
                ? 'Если вы уже оплатили старый счёт, трафик всё равно зачислится'
                : order.kind === 'DEVICE_ADDON'
                  ? 'Если вы уже оплатили старый счёт, получите устройства или дни подписки на оставшуюся сумму'
                  : 'Если вы уже оплатили старый, дни всё равно зачислятся'}</p>
              <p>
                <button type="button" aria-describedby="replacement-note" disabled={busy}
                  onClick={() => activation.mutate({ type: 'cancel', id: order.id })}>
                  Отменить
                </button>
                {' '}
                <button type="button" aria-describedby="replacement-note" disabled={busy}
                  onClick={() => activation.mutate({ type: 'replace', id: order.id })}>
                  Новый счёт
                </button>
              </p>
            </>
          )}
        </section>
      )}
    </>
  );
}
