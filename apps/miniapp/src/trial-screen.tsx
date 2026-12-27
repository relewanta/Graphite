import { useState } from 'react';
import { useTrial } from './use-trial';
import { MiniappError } from './trial-api';

const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

function Key({ url }: { url: string }) {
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
      <label>Ссылка подписки <input type="url" readOnly value={url} /></label>
      <button type="button" onClick={() => void copy()}>Скопировать ссылку</button>
      <p role="status">{message}</p>
    </>
  );
}

export function TrialScreen({ initData }: { initData: string }) {
  const { trial, activation } = useTrial(initData);
  const error = activation.error ?? trial.error;
  const state = trial.data;

  if (error instanceof MiniappError && error.status === 401) {
    return <p role="alert">{error.message}</p>;
  }
  if (trial.isPending) {
    return <p role="status">Загружаем данные…</p>;
  }

  return (
    <>
      {error && <p role="alert">Не удалось обновить данные. Попробуйте ещё раз.</p>}
      {!state && <button type="button" onClick={() => void trial.refetch()}>Повторить запрос</button>}
      {state?.status === 'available' && (
        <>
          <p>Пробный доступ на 3 дня. До 3 устройств, трафик без ограничений.</p>
          <button type="button" disabled={activation.isPending} onClick={() => activation.mutate()}>
            Получить пробный доступ
          </button>
        </>
      )}
      {state?.status === 'pending' && <p role="status">Готовим ссылку подписки…</p>}
      {state?.status === 'failed' && <p role="alert">Не удалось выдать пробный доступ. Обратитесь в поддержку.</p>}
      {state?.status === 'issued' && Date.parse(state.expiresAt) > Date.now() && (
        <>
          <p>Пробный доступ до {dateFormat.format(new Date(state.expiresAt))}.</p>
          <Key url={state.subscriptionUrl} />
        </>
      )}
      {(state?.status === 'expired' ||
        (state?.status === 'issued' && Date.parse(state.expiresAt) <= Date.now())) &&
        <p>Пробный доступ закончился.</p>}
    </>
  );
}
