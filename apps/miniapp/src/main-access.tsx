import { Alert, AlertDescription, Button, Card, CardContent, CardHeader } from '@graphite/ui';
import type { AccessStatus } from '@graphite/shared';
import { SubscriptionLink } from './subscription-link';

const expiryDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long' });
const expiryTime = new Intl.DateTimeFormat('ru', { year: 'numeric', hour: 'numeric', minute: '2-digit' });

export function MainAccess({ access, busy, onActivate }: {
  access: AccessStatus;
  busy: boolean;
  onActivate: () => void;
}) {
  const activeUntil = access.status === 'issued' ? new Date(access.expiresAt) : null;
  const active = access.status === 'issued' && activeUntil !== null && activeUntil.getTime() > Date.now();

  return (
    <section aria-labelledby="main-access-heading">
      <Card>
        <CardHeader>
          <h2 className="m-0 text-lg font-semibold" id="main-access-heading">Основной доступ</h2>
        </CardHeader>
        <CardContent className="grid gap-4">
          {access.status === 'available' && (
            <>
              <div className="access-highlight rounded-lg p-4 text-highlight-foreground">
                <p className="m-0 font-medium">
                  Пробный доступ на <span className="my-1 block text-metric font-bold tracking-tight">3 дня<span className="sr-only">.</span></span>
                </p>
                <p className="m-0 mt-2">{access.deviceLimit} {access.deviceLimit === 1 ? 'устройство' : 'устройств'}, основной трафик без ограничений.</p>
              </div>
              <Button type="button" disabled={busy} onClick={onActivate} className="h-action">
                Получить пробный доступ
              </Button>
            </>
          )}
          {access.status === 'updating' && <p className="m-0" role="status">Оплата подтверждена, доступ обновляется</p>}
          {access.status === 'pending' && <p className="m-0" role="status">Готовим ссылку подписки…</p>}
          {access.status === 'failed' && (
            <Alert variant="destructive">
              <AlertDescription>Не удалось выдать пробный доступ. Обратитесь в поддержку.</AlertDescription>
            </Alert>
          )}
          {active && (
            <>
              <div className="access-highlight grid gap-2 rounded-lg p-4 text-highlight-foreground">
                <p className="m-0 font-medium">{access.paid ? 'Доступ' : 'Пробный доступ'} до</p>
                <time dateTime={access.expiresAt} className="grid gap-1">
                  <span className="text-metric font-bold tracking-tight tabular-nums">{expiryDate.format(activeUntil)}</span>
                  <span>{expiryTime.format(activeUntil)}</span>
                </time>
              </div>
              <SubscriptionLink key={access.subscriptionUrl} url={access.subscriptionUrl} />
            </>
          )}
          {(access.status === 'expired' || (access.status === 'issued' && !active)) &&
            <p className="m-0">{access.paid ? 'Доступ закончился.' : 'Пробный доступ закончился.'}</p>}
        </CardContent>
      </Card>
    </section>
  );
}
