import { useState } from 'react';
import type { BillingOrder, BillingResult } from '@graphite/shared';
import { useTrial } from './use-trial';
import { MiniappError } from './trial-api';
import { MainAccess } from './main-access';
import { AccessOperations } from './access-operations';
import { useAccessOperations } from './use-access-operations';

const priceFormat = new Intl.NumberFormat('ru', { style: 'currency', currency: 'RUB' });
const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

const gigabytes = 1_073_741_824;
const trafficFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });

function purchaseName({ kind, trafficBytes }: Pick<BillingOrder, 'kind' | 'trafficBytes'>) {
  if (kind === 'TRAFFIC_PACKAGE') {
    return trafficBytes ? `${trafficFormat.format(trafficBytes / gigabytes)} ГБ для белых списков` : 'Пакет трафика для белых списков';
  }
  return kind === 'DEVICE_ADDON' ? 'Дополнительные устройства' : 'Подписка';
}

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
  const { trial, activation, expired, online, remaining, quota } = useTrial(initData);
  const [quantity, setQuantity] = useState(1);
  const busy = !online || activation.isPending;
  const error = activation.error ?? trial.error;
  const state = trial.data?.access;
  const active = state?.status === 'issued' && Date.parse(state.expiresAt) > Date.now();
  const controls = useAccessOperations(initData, active, !!state && state.status !== 'available' && !expired);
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

  return (
    <>
      {!online && <p role="status">Нет сети. Показаны последние загруженные данные.</p>}
      {online && error && <p role="alert">{error instanceof MiniappError ? error.message : "Не удалось обновить данные. Попробуйте ещё раз."}</p>}
      {!state && <button type="button" disabled={!online} onClick={() => void trial.refetch()}>Повторить запрос</button>}
      {state && (
        <MainAccess access={rotating ? { status: 'rotating' } : state} busy={busy} onActivate={() => activation.mutate({ type: 'trial' })} />
      )}
      <AccessOperations controls={controls} active={active} rotating={rotating} online={online} />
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
              <form key={devices.nextLimit} onSubmit={(event) => {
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
        <section aria-label="Оплата">
          <p>30 дней, лимит устройств — {devices?.renewalDevices ?? 3}, безлимитный трафик. {priceFormat.format(billing.priceKopecks / 100)}</p>
          {!order && (
            <button type="button" disabled={busy} onClick={() => activation.mutate({ type: 'renewal' })}>
              {state?.status === 'issued' || state?.status === 'expired' || state?.status === 'updating'
                ? 'Продлить подписку' : 'Купить подписку'}
            </button>
          )}
          {!order && result && !activation.isPending &&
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
