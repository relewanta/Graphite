import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { backupProblem, deliverPending, observe, observePanel, readState, saveState } from '../src/operations/incidents.js';

const minute = 60_000;

it('checks the seven-hour threshold against the delivered snapshot, including the first backup', () => {
  const activated = 1_800_000_000_000;
  const snapshot = activated + minute;
  const receipt = `${snapshot / 1_000} 42`;
  expect(backupProblem(activated + 420 * minute - 1, activated, '', '')).toBeNull();
  expect(backupProblem(activated + 420 * minute, activated, '', '')).toContain('7 часов');
  expect(backupProblem(snapshot + 420 * minute - 1, activated, receipt, '')).toBe(false);
  expect(backupProblem(snapshot + 420 * minute, activated, receipt, '')).toContain('7 часов');
});

it('reports oversized files immediately and requires a new receipt to resolve the incident', () => {
  const activated = 1_800_000_000_000;
  const previous = `${activated / 1_000} 42`;
  const stamp = activated / 1_000 + 60;
  expect(backupProblem(activated + minute, activated, previous, `${stamp} oversize 47185921`)).toContain('45 МиБ');
  expect(backupProblem(activated + minute, activated, previous, `${stamp + 1} upload`)).toBeNull();
  expect(backupProblem(activated + 2 * minute, activated, `${stamp + 1} 43`, `${stamp + 1} upload`)).toBe(false);
});

it('persists open incidents through restart and sends only one recovery after two successful probes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graphite-operations-test-'));
  const path = join(directory, 'incidents');
  const telegram = { sendMessage: vi.fn().mockResolvedValue(undefined) };
  try {
    let state = await readState(path);
    observePanel(state, 'unavailable', minute);
    observePanel(state, 'authorization', 2 * minute);
    expect(state.incidents.panel).toBeUndefined();
    observePanel(state, 'authorization', 3 * minute);
    await saveState(path, state);
    await deliverPending(state, telegram, '99', 3 * minute, () => saveState(path, state));
    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
    expect(telegram.sendMessage).toHaveBeenLastCalledWith('99', expect.stringContaining('авторизацию'));

    state = await readState(path);
    observePanel(state, 'authorization', 4 * minute);
    observePanel(state, 'ok', 5 * minute);
    await deliverPending(state, telegram, '99', 5 * minute, () => saveState(path, state));
    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
    observePanel(state, 'ok', 6 * minute);
    await deliverPending(state, telegram, '99', 6 * minute, () => saveState(path, state));
    expect(telegram.sendMessage).toHaveBeenCalledTimes(2);
    expect(telegram.sendMessage).toHaveBeenLastCalledWith('99', expect.stringContaining('Восстановлено'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('backs off after a Telegram failure and keeps the incident open when its source is unknown', async () => {
  const state = { panelFailures: 0, panelSuccesses: 0, incidents: {} };
  const telegram = { sendMessage: vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue(undefined) };
  const persist = vi.fn().mockResolvedValue(undefined);
  observe(state, 'backup', 'Бэкап Graphite', 'Нет копии', minute);
  await deliverPending(state, telegram, '99', minute, persist);
  observe(state, 'backup', 'Бэкап Graphite', null, 2 * minute);
  await deliverPending(state, telegram, '99', 2 * minute, persist);
  expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
  await deliverPending(state, telegram, '99', 6 * minute, persist);
  expect(telegram.sendMessage).toHaveBeenCalledTimes(2);
});
