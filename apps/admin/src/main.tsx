import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError, api, errorText } from './api.js';
import type { Session } from './api.js';
import { Broadcast } from './broadcast.js';
import { Journal, Problems } from './payments.js';
import { Users } from './users.js';
import './layout.css';

const pages = { users: 'Пользователи', problems: 'Проблемные платежи', broadcast: 'Рассылки', audit: 'Журнал' } as const;

function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState<keyof typeof pages>('users');
  const request = useMemo(() => api(session, () => {
    setSession(null);
    setError('Сессия истекла. Войдите снова.');
  }), [session]);

  useEffect(() => {
    void api(null)<Session>('session').then(setSession).catch((issue) => {
      if (!(issue instanceof ApiError) || issue.status !== 401) setError(errorText(issue));
    }).finally(() => setChecking(false));
  }, []);

  async function logout(all: boolean) {
    setError('');
    setBusy(true);
    try {
      await request('logout', 'POST', { all });
      setSession(null);
    } catch (issue) {
      setError(errorText(issue));
    } finally {
      setBusy(false);
    }
  }

  return <main>
    <h1>Администрирование Graphite</h1>
    {error && <p role="alert">{error}</p>}
    {checking ? <p role="status">Проверка сессии…</p> : session ? <>
      <p>Вход выполнен как {session.login}</p>
      <button disabled={busy} onClick={() => void logout(false)}>Выйти</button>
      <button disabled={busy} onClick={() => void logout(true)}>Выйти везде</button>
      <nav aria-label="Разделы"><ul>{Object.entries(pages).map(([id, label]) => <li key={id}>
        <button aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id as keyof typeof pages)}>{label}</button>
      </li>)}</ul></nav>
      {page === 'users' && <Users request={request} />}
      {page === 'problems' && <Problems request={request} />}
      {page === 'broadcast' && <Broadcast request={request} />}
      {page === 'audit' && <Journal request={request} />}
    </> : <form onSubmit={(event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      setBusy(true);
      setError('');
      void api(null)<Session>('login', 'POST', {
        login: String(fields.get('login') ?? '').trim().toLowerCase(), password: fields.get('password'), code: fields.get('code'),
      }).then((result) => {
        form.reset();
        setSession(result);
      }).catch((issue) => setError(errorText(issue))).finally(() => setBusy(false));
    }}>
      <label>Логин <input name="login" autoComplete="username" autoCapitalize="none" maxLength={64} required /></label>
      <label>Пароль <input name="password" type="password" autoComplete="current-password" required /></label>
      <label>Код приложения <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>
      <button disabled={busy}>Войти</button>
    </form>}
  </main>;
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing root element.');
createRoot(root).render(<App />);
