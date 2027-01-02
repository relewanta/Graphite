import { useState } from 'react';
import { MiniappError } from './trial-api';
import type { RefreshMiniapp } from './miniapp-refresh';
import type { useAccessOperations } from './use-access-operations';

export function AccessOperations({ controls, active, rotating, online, refresh }: {
  controls: ReturnType<typeof useAccessOperations>;
  active: boolean;
  rotating: boolean;
  online: boolean;
  refresh: RefreshMiniapp;
}) {
  const [confirm, setConfirm] = useState(false);
  const { devices, operation, change } = controls;
  const pending = operation.data?.status === 'pending';
  const disabled = !online || pending || rotating || change.isPending || operation.isPending;
  if (!active && !rotating && !pending) return null;
  return (
    <section aria-label="Привязанные устройства и ссылка">
      <h2>Привязанные устройства</h2>
      {rotating || (pending && operation.data?.kind === 'rotate')
        ? <p role="status">Перевыпускаем ссылку…</p>
        : pending && <p role="status">Отвязываем устройство…</p>}
      {active && !rotating && (
        <>
          {online && devices.isPending && <p role="status">Загружаем устройства…</p>}
          {online && devices.isError && !devices.data && (
            <>
              <p role="alert">Не удалось загрузить список устройств.</p>
              <button type="button" onClick={() => void refresh()}>Повторить запрос</button>
            </>
          )}
          {devices.data && (
            <>
              <p>Лимит устройств — {devices.data.limit}.</p>
              {devices.data.devices.length >= devices.data.limit && <p>Все слоты устройств заняты.</p>}
              {devices.data.devices.length === 0 && <p>Привязанных устройств пока нет.</p>}
              {devices.data.devices.length > 0 && (
                <>
                  <p>Отвязка освобождает слот. Для полного отключения устройства перевыпустите ссылку.</p>
                  <ul>
                    {devices.data.devices.map((device) => (
                      <li key={device.id}>
                        {[device.model, device.platform, device.osVersion].filter(Boolean).join(' ') || device.client || 'Устройство'}{' '}
                        <button type="button" disabled={disabled} onClick={() => change.mutate(device.id)}>Отвязать</button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
          {!confirm && <button type="button" disabled={disabled} onClick={() => setConfirm(true)}>Перевыпустить ссылку</button>}
          {confirm && (
            <div>
              <p>VPN отключится на всех устройствах. Если Telegram открывается только через этот VPN,
                сначала обеспечьте другой доступ к Telegram. После перевыпуска здесь появится новая ссылка.</p>
              <button type="button" disabled={disabled}
                onClick={() => change.mutate(null, { onSuccess: () => setConfirm(false) })}>Подтвердить перевыпуск</button>{' '}
              <button type="button" disabled={change.isPending} onClick={() => setConfirm(false)}>Отмена</button>
            </div>
          )}
        </>
      )}
      {change.error && <p role="alert">{change.error instanceof MiniappError ? change.error.message : 'Повторите запрос.'}</p>}
    </section>
  );
}
