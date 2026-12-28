import { useEffect, useState } from 'react';
import { errorText, formattedDate, orderState, rubles } from './api.js';
import type { Audit, Problem, Request } from './api.js';

export function Problems({ request }: { request: Request }) {
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const [error, setError] = useState('');
  const [resultMessage, setResultMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    void request<Problem[]>('problems').then(setProblems).catch((issue) => setError(errorText(issue)));
  }, [request]);
  async function operate(id: string, action: 'recheck' | 'close') {
    if (action === 'close' && !window.confirm('Запросить закрытие этого счёта? Сначала будет проверен статус платежа.')) return;
    setBusy(id);
    setError('');
    setResultMessage('');
    try {
      const result = await request<{ state: string; unavailable: boolean }>(`orders/${id}/${action}`, 'POST', { confirmed: true });
      const prefix = result.unavailable ? 'Не удалось проверить платёж. ' : '';
      const state = orderState(result.state);
      const message = action === 'close' && result.state !== 'CLOSED' ? `${prefix}Счёт остаётся в работе. ${state}.` : `${prefix}${state}.`;
      setResultMessage(`Заказ ${id}. ${message}`);
      setProblems(await request<Problem[]>('problems'));
    } catch (issue) {
      setError(errorText(issue));
    } finally {
      setBusy(null);
    }
  }
  return <section aria-labelledby="problems-title">
    <h2 id="problems-title">Проблемные платежи</h2>
    {error && <p role="alert">{error}</p>}
    {resultMessage && <p role="status">{resultMessage}</p>}
    {problems?.length === 0 && <p>Проблемных платежей нет.</p>}
    {problems?.map((payment) => <article key={payment.id}>
      <h3>Заказ {payment.id}</h3>
      <p>Telegram ID {payment.telegramId} · {rubles(payment.amountKopecks)} · {orderState(payment.state)}</p>
      <ul>{payment.reasons.map((reason) => <li key={reason.kind}>
        {reason.resolved && 'Восстановлено · '}{reason.text.split('\n')[0]}
      </li>)}</ul>
      <button disabled={busy !== null} onClick={() => void operate(payment.id, 'recheck')}>Перепроверить</button>
      <button disabled={busy !== null} onClick={() => void operate(payment.id, 'close')}>Закрыть</button>
    </article>)}
  </section>;
}

const labels: Record<string, string> = {
  recheck: 'Перепроверка', close: 'Закрытие счёта', login: 'Вход', logout: 'Выход',
  logout_all: 'Выход везде', account_create: 'Создание аккаунта', account_reset: 'Сброс аккаунта',
  days: 'Добавление дней', gigabytes: 'Добавление ГБ', broadcast_launch: 'Запуск рассылки',
};

export function Journal({ request }: { request: Request }) {
  const [entries, setEntries] = useState<Audit[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void request<Audit[]>('audit').then(setEntries).catch((issue) => setError(errorText(issue)));
  }, [request]);
  return <section aria-labelledby="journal-title">
    <h2 id="journal-title">Журнал действий</h2>
    {error && <p role="alert">{error}</p>}
    {entries?.length === 0 && <p>Записей пока нет.</p>}
    <ul>{entries?.map((entry) => <li key={entry.id}>
      {formattedDate(entry.createdAt)} · {entry.actor} · {labels[entry.action] ?? entry.action} · {entry.target} · {entry.result}
      {entry.detail !== null && <details><summary>Подробности</summary><pre>{JSON.stringify(entry.detail, null, 2)}</pre></details>}
    </li>)}</ul>
  </section>;
}
