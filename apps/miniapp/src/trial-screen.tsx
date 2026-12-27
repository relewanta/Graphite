import { useState } from 'react';
import { useTrial } from './use-trial';
import { MiniappError } from './trial-api';

const priceFormat = new Intl.NumberFormat('ru', { style: 'currency', currency: 'RUB' });
const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

const gigabytes = 1_073_741_824;
const trafficFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });

function Key({ url, label = 'Ссылка подписки' }: { url: string; label?: string }) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setMessage('Ссылка скопирована.');
    } catch {
      setMessage('Не удалось скопировать ссылку. Выделите её и скопируйте вручную.');
    }
  }
  return (
    <>
      <label>{label} <input type="url" readOnly value={url} /></label>
      <button type="button" onClick={() => void copy()}>Скопировать ссылку</button>
      <p role="status">{message}</p>
    </>
  );
}

export function TrialScreen({ initData }: { initData: string }) {
  const { trial, activation, expired, remaining, quota } = useTrial(initData);
  const [quantity, setQuantity] = useState(1);
  const error = activation.error ?? trial.error;
  const state = trial.data?.access;
  const billing = trial.data?.billing;
  const white = trial.data?.white;
  const devices = billing?.devices;
  const offer = devices?.offers.find((item) => item.quantity === quantity) ?? devices?.offers[0];
  const order = remaining > 0 ? billing?.order : null;
  const countdown = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;

  if (expired) return <p role="alert">Откройте Graphite заново из Telegram.</p>;
  if (trial.isPending) {
    return <p role="status">Загружаем данные…</p>;
  }

  return (
    <>
      {error && <p role="alert">{error instanceof MiniappError ? error.message : "Не удалось обновить данные. Попробуйте ещё раз."}</p>}
      {!state && <button type="button" onClick={() => void trial.refetch()}>Повторить запрос</button>}
      {state?.status === 'available' && (
        <>
          <p>Пробный доступ на 3 дня. До 3 устройств, трафик без ограничений.</p>
          <button type="button" disabled={activation.isPending} onClick={() => activation.mutate({ type: 'trial' })}>
            Получить пробный доступ
          </button>
        </>
      )}
      {state?.status === 'updating' && <p role="status">Оплата подтверждена, доступ обновляется</p>}
      {state?.status === 'pending' && <p role="status">Готовим ссылку подписки…</p>}
      {state?.status === 'failed' && <p role="alert">Не удалось выдать пробный доступ. Обратитесь в поддержку.</p>}
      {state?.status === 'issued' && Date.parse(state.expiresAt) > Date.now() && (
        <>
          <p>{state.paid ? "Доступ" : "Пробный доступ"} до {dateFormat.format(new Date(state.expiresAt))}.</p>
          <Key url={state.subscriptionUrl} />
        </>
      )}
      {(state?.status === 'expired' ||
        (state?.status === 'issued' && Date.parse(state.expiresAt) <= Date.now())) &&
        <p>{state.paid ? "Доступ закончился." : "Пробный доступ закончился."}</p>}
      {white && (white.canBuy || white.status !== 'unissued') && (
        <section aria-label="Белые списки">
          <h2>Белые списки</h2>
          {white.subscriptionUrl && <Key url={white.subscriptionUrl} label="Ссылка для белых списков" />}
          {white.subscriptionUrl && quota && <p>Осталось {trafficFormat.format(quota.remainingBytes / gigabytes)} из {trafficFormat.format(quota.limitBytes / gigabytes)} ГБ</p>}
          {white.status === 'updating' && <p role="status">Обновляем доступ к белым спискам…</p>}
          {white.canBuy && white.package && !order && (
            <button type="button" disabled={activation.isPending} onClick={() => activation.mutate({ type: 'white-package' })}>
              Купить {trafficFormat.format(white.package.bytes / gigabytes)} ГБ за {priceFormat.format(white.package.priceKopecks / 100)}
            </button>
          )}
        </section>
      )}
      {devices && (devices.offers.length > 0 || state?.status === 'issued' || state?.status === 'updating' || devices.canReduce) && (
        <section aria-label="Устройства">
          <h2>Устройства</h2>
          <p>Текущий лимит — {devices.limit}.</p>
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
              <button type="button" disabled={activation.isPending}
                onClick={() => activation.mutate({ type: 'buy-devices', quantity: offer.quantity })}>
                Докупить за {priceFormat.format(offer.amountKopecks / 100)}
              </button>
            </>
          )}
          {devices.canReduce && (
            <>
              <p>При снижении привязки основной и белой подписок сбросятся. Обновите подписку на нужных устройствах.</p>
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
                <button type="submit" disabled={activation.isPending}>Запланировать снижение</button>
              </form>
              {devices.requestedLimit !== null &&
                <button type="button" disabled={activation.isPending}
                  onClick={() => activation.mutate({ type: 'reduce-devices', limit: null })}>Отменить снижение</button>}
            </>
          )}
        </section>
      )}
      {billing && (
        <section aria-label="Оплата">
          <p>30 дней, лимит устройств — {devices?.renewalDevices ?? 3}, безлимитный трафик. {priceFormat.format(billing.priceKopecks / 100)}</p>
          {!order && (
            <button type="button" disabled={activation.isPending} onClick={() => activation.mutate({ type: 'renewal' })}>
              {state?.status === 'issued' || state?.status === 'expired' || state?.status === 'updating'
                ? 'Продлить подписку' : 'Купить подписку'}
            </button>
          )}
          {order && (
            <>
              <p>{order.kind === 'TRAFFIC_PACKAGE' ? 'Пакет трафика для белых списков' : order.kind === 'DEVICE_ADDON' ? 'Дополнительные устройства' : 'Подписка'}. Счёт на {priceFormat.format(order.amountKopecks / 100)}</p>
              {order.state === 'CREATING' && <p role="status">Создаём платёжную ссылку…</p>}
              <p>Счёт действует ещё <time dateTime={`PT${remaining}S`}>{countdown}</time>.</p>
              {(order.state === 'UNKNOWN' || order.state === 'REVIEW') &&
                <p role="status">Статус оплаты уточняется. Проверка продолжится автоматически.</p>}
              {order.state === 'WAITING' && (
                <p>Ожидаем оплату.</p>
              )}
              {order.url && (
                <a href={order.url} target="_blank" rel="noopener noreferrer">
                  {order.transactionPending ? 'Вернуться к оплате в том же браузере' : 'Оплатить через СБП'}
                </a>
              )}
              <p>
                <button type="button" disabled={activation.isPending} onClick={() => activation.mutate({ type: 'check', id: order.id })}>
                  Проверить оплату
                </button>
              </p>
              <p id="replacement-note">{order.kind === 'TRAFFIC_PACKAGE'
                ? 'Если вы уже оплатили старый счёт, трафик всё равно зачислится'
                : order.kind === 'DEVICE_ADDON'
                  ? 'Если вы уже оплатили старый счёт, получите устройства или дни подписки на оставшуюся сумму'
                  : 'Если вы уже оплатили старый, дни всё равно зачислятся'}</p>
              <p>
                <button type="button" aria-describedby="replacement-note" disabled={activation.isPending}
                  onClick={() => activation.mutate({ type: 'cancel', id: order.id })}>
                  Отменить
                </button>
                {' '}
                <button type="button" aria-describedby="replacement-note" disabled={activation.isPending}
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
