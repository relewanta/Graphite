import { useQuery } from '@tanstack/react-query';
import type { ProfileHistory } from '@graphite/shared';
import { dateFormat, priceFormat, purchaseName } from './billing-display';
import { fetchHistory } from './trial-api';

function paymentStatus(payment: ProfileHistory['payments'][number]) {
  if (payment.refund === 'partial') return 'Оплата частично возвращена.';
  if (payment.refund === 'chargeback') return 'Платёж оспорен и отменён.';
  if (payment.paymentConfirmed) return 'Оплата подтверждена.';
  if (payment.state === 'REVIEW' || payment.state === 'UNKNOWN') return 'Статус оплаты уточняется.';
  if (payment.expired) return 'Срок счёта истёк.';
  if (payment.state === 'CLOSED' || payment.state === 'CLOSING') return 'Счёт закрыт или закрывается.';
  return 'Оплата ожидается.';
}

const fulfillmentStatus = {
  pending: 'Ожидаем выдачу покупки.',
  issued: 'Покупка выдана.',
  review: 'Выдача на проверке.',
};

export default function Profile({ initData, onStories, onClose }: {
  initData: string;
  onStories: () => void;
  onClose: () => void;
}) {
  const history = useQuery({
    queryKey: ['profile-history', initData],
    queryFn: ({ signal }) => fetchHistory(initData, signal),
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: false,
  });

  return (
    <section>
      <h1>Профиль</h1>
      <button type="button" onClick={onStories}>Посмотреть истории</button>
      <button type="button" disabled>Канал</button>
      <button type="button" onClick={onClose}>На главную</button>
      {history.isPending && <p role="status">Загружаем историю…</p>}
      {history.isError && <p role="alert">{history.error.message}{' '}
        <button type="button" onClick={() => void history.refetch()}>Повторить запрос</button>
      </p>}
      {history.data && <>
        <section>
          <h2>История платежей</h2>
          {history.data.payments.length === 0 ? <p>Платежей пока нет.</p> : (
            <ul>{history.data.payments.map((payment) => (
              <li key={payment.id}>
                {purchaseName(payment)} · {priceFormat.format(payment.amountKopecks / 100)} ·{' '}
                <time dateTime={payment.createdAt}>{dateFormat.format(new Date(payment.createdAt))}</time>
                <p>{paymentStatus(payment)}</p>
                {payment.fulfillment && <p>{fulfillmentStatus[payment.fulfillment]}</p>}
              </li>
            ))}</ul>
          )}
        </section>
        <section>
          <h2>История напоминаний</h2>
          {history.data.reminders.length === 0 ? <p>Напоминаний пока нет.</p> : (
            <ul>{history.data.reminders.map(({ days, expiresAt, sentAt }) => (
              <li key={`${expiresAt}/${days}`}>
                Напоминание об окончании подписки за {days === 1 ? '1 день' : `${days} дня`}.{' '}
                {sentAt ? <time dateTime={sentAt}>{dateFormat.format(new Date(sentAt))}</time> : (
                  <>Срок подписки до <time dateTime={expiresAt}>{dateFormat.format(new Date(expiresAt))}</time></>
                )}
              </li>
            ))}</ul>
          )}
        </section>
      </>}
    </section>
  );
}
