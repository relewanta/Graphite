import { useRef, useState } from 'react';
import { ApiError, errorText, formattedDate, gigabytes, orderState, rubles } from './api.js';
import type { Request, UserCard, UserMatch } from './api.js';

export function Users({ request }: { request: Request }) {
  const [results, setResults] = useState<UserMatch[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [card, setCard] = useState<UserCard | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ id: string; user: string; kind: string; amount: number } | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (issue) {
      setError(errorText(issue));
    } finally {
      setBusy(false);
    }
  }

  return <section aria-labelledby="users-title">
    <h2 id="users-title">Пользователи</h2>
    <form onSubmit={(event) => {
      event.preventDefault();
      const query = String(new FormData(event.currentTarget).get('query') ?? '');
      void run(async () => {
        setSelected(null);
        setCard(null);
        setMessage('');
        setResults(await request<UserMatch[]>(`users?q=${encodeURIComponent(query)}`));
      });
    }}>
      <label>Telegram ID или username <input name="query" required maxLength={33} /></label>
      <button disabled={busy}>Найти</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {results?.length === 0 && <p>Пользователи не найдены.</p>}
    {!!results?.length && <ul>{results.map((user) => <li key={user.userId}>
      <button disabled={busy} onClick={() => void run(async () => {
        setMessage('');
        setCard(await request<UserCard>(`users/${user.userId}`));
        setSelected(user.userId);
      })}>{user.telegramId}{user.username && ` · @${user.username}`}</button>
    </li>)}</ul>}
    {card && selected && <>
      <h3>{card.telegramId}{card.username && ` · @${card.username}`}</h3>
      <dl>
        <dt>Подтверждённый срок</dt><dd>{formattedDate(card.access?.expiresAt ?? null)}</dd>
        <dt>Основной доступ</dt><dd>{card.access?.active ? 'Активен' : 'Неактивен'}{card.access?.state === 'PENDING' && ' · обновляется'}</dd>
        <dt>Ожидаемый срок</dt><dd>{card.access?.state === 'PENDING'
          ? formattedDate(card.access.paidUntil ?? card.access.manualUntil) : '—'}</dd>
        <dt>Лимит устройств</dt><dd>{card.access?.issued ? card.access.confirmedDeviceLimit : '—'}</dd>
        <dt>Лимит устройств белого доступа</dt><dd>{card.white?.deviceLimit ?? '—'}</dd>
        <dt>Белый трафик</dt><dd>{card.white ? <>
          {card.white.quota ? `Осталось ${gigabytes(card.white.quota.remainingBytes)} из ${gigabytes(card.white.quota.limitBytes)}` : 'Остаток недоступен'}
          {' · '}начислено {gigabytes(card.white.targetBytes)}{card.white.pending && ' · обновляется'}
        </> : '—'}</dd>
      </dl>
      {card.access?.issued && <form key={selected} onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const kind = String(fields.get('kind'));
        const amount = Number(fields.get('amount'));
        let operation = pending.current;
        if (!operation || operation.user !== selected || operation.kind !== kind || operation.amount !== amount) {
          operation = { id: crypto.randomUUID(), user: selected, kind, amount };
          pending.current = operation;
        }
        const { id } = operation;
        void run(async () => {
          try {
            await request(`users/${selected}/grants/${id}`, 'POST', { kind, amount });
            pending.current = null;
            setMessage('Начисление принято. Доступ обновится после подтверждения панели.');
            setCard(await request<UserCard>(`users/${selected}`));
          } catch (issue) {
            if (issue instanceof ApiError && issue.status < 500) pending.current = null;
            throw issue;
          }
        });
      }}>
        <label>Начисление <select name="kind"><option value="days">Дни</option><option value="gigabytes">ГБ</option></select></label>
        <label>Количество <input name="amount" type="number" min={1} step={1} required /></label>
        <button disabled={busy}>Добавить</button>
      </form>}
      <button disabled={busy} onClick={() => void run(async () => setCard(await request<UserCard>(`users/${selected}`)))}>Обновить карточку</button>
      <h4>Платежи</h4>
      {!card.payments.length && <p>Платежей пока нет.</p>}
      <ul>{card.payments.map((order) => <li key={order.id}>
        {formattedDate(order.createdAt)} · {rubles(order.amountKopecks)} · {orderState(order.state)}
        {order.payment && ` · ${order.payment.status}`}
      </li>)}</ul>
    </>}
  </section>;
}
