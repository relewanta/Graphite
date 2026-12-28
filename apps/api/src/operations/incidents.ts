import { readFile, rename, writeFile } from 'node:fs/promises';
import { GrammyError } from 'grammy';
import type { Api } from 'grammy';

const minute = 60_000;
const backupDeadline = 7 * 60 * minute;
const retryDelays = [5, 15, 60];

type Pending = { text: string; attempt: number; nextAt: number };
type Incident = { active: boolean; announced: boolean; pending?: Pending };
export interface MonitorState {
  panelFailures: number;
  panelSuccesses: number;
  incidents: Partial<Record<string, Incident>>;
}

export async function readOptional(path: string) {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export async function readState(path: string): Promise<MonitorState> {
  const saved = await readOptional(path);
  return saved ? JSON.parse(saved) as MonitorState : { panelFailures: 0, panelSuccesses: 0, incidents: {} };
}

export async function saveState(path: string, state: MonitorState) {
  await writeFile(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

export function backupProblem(now: number, startedAt: number, receipt: string, lastAttempt: string): string | false | null {
  const deliveredAt = Number(receipt.split(' ')[0]) * 1_000;
  const [stamp, phase, size] = lastAttempt.split(' ');
  const hasNewerAttempt = Number(stamp) * 1_000 > deliveredAt;
  if (hasNewerAttempt && phase === 'oversize') {
    return `Зашифрованный файл превышает 45 МиБ (${Number(size)} байт).`;
  }
  if (now - (deliveredAt || startedAt) >= backupDeadline) {
    const detail: Record<string, string> = {
      prepare: 'подготовка', dump: 'снимок PostgreSQL', encrypt: 'шифрование', upload: 'отправка в Telegram',
    };
    return `Свежая доставленная копия отсутствует 7 часов. Последний этап: ${detail[phase] ?? 'ожидание запуска'}.`;
  }
  // While a newer run is in progress, only a new receipt can close an oversize incident.
  return hasNewerAttempt || !deliveredAt ? null : false;
}

export function observe(state: MonitorState, key: string, label: string, problem: string | false | null, now: number) {
  if (problem === null) return;
  const previous = state.incidents[key];
  if (problem && !previous?.active) {
    state.incidents[key] = {
      active: true, announced: false, pending: { text: `${label}\n${problem}`, attempt: 0, nextAt: now },
    };
  } else if (problem === false && previous?.active) {
    if (previous.announced) {
      state.incidents[key] = {
        active: false, announced: true, pending: { text: `Восстановлено: ${label}`, attempt: 0, nextAt: now },
      };
    } else {
      delete state.incidents[key];
    }
  }
}

export function observePanel(state: MonitorState, result: 'ok' | 'unavailable' | 'authorization', now: number) {
  if (result === 'ok') {
    state.panelFailures = 0;
    state.panelSuccesses = Math.min(2, state.panelSuccesses + 1);
    if (state.panelSuccesses === 2) observe(state, 'panel', 'Проверка Remnawave', false, now);
  } else {
    state.panelSuccesses = 0;
    state.panelFailures = Math.min(3, state.panelFailures + 1);
    if (state.panelFailures === 3) {
      observe(state, 'panel', 'Проверка Remnawave', result === 'authorization'
        ? 'Панель отклонила авторизацию API.' : 'Панель недоступна или вернула неожиданный ответ API.', now);
    }
  }
}

export async function deliverPending(state: MonitorState, telegram: Pick<Api, 'sendMessage'>, owner: string,
  now: number, persist: () => Promise<void>) {
  for (const [key, incident] of Object.entries(state.incidents)) {
    const pending = incident?.pending;
    if (!incident || !pending || pending.nextAt > now) continue;
    const delay = retryDelays[pending.attempt];
    if (delay === undefined) {
      delete incident.pending;
    } else {
      pending.attempt++;
      pending.nextAt = now + delay * minute;
    }
    // Reserve the retry before sending so a killed process cannot retry on the next tick.
    await persist();
    let rateLimited = false;
    try {
      await telegram.sendMessage(owner, pending.text);
      if (incident.active) {
        incident.announced = true;
        delete incident.pending;
      } else {
        delete state.incidents[key];
      }
    } catch (error) {
      console.warn(`Unable to deliver operations notification (${key}).`);
      rateLimited = error instanceof GrammyError && error.error_code === 429;
      const retryAfter = error instanceof GrammyError ? (error.parameters.retry_after ?? 0) * 1_000 : 0;
      const permanent = error instanceof GrammyError && error.error_code < 500 && !rateLimited;
      if (permanent) delete incident.pending;
      if (rateLimited) {
        for (const other of Object.values(state.incidents)) {
          if (other?.pending) other.pending.nextAt = Math.max(other.pending.nextAt, now + (retryAfter || minute));
        }
      }
    }
    await persist();
    if (rateLimited) return;
  }
}
