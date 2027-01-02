import type { BillingOrder } from '@graphite/shared';

export const priceFormat = new Intl.NumberFormat('ru', { style: 'currency', currency: 'RUB' });
export const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

export const gigabytes = 1_073_741_824;
export const trafficFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });

export function purchaseName({ kind, trafficBytes }: Pick<BillingOrder, 'kind' | 'trafficBytes'>) {
  if (kind === 'TRAFFIC_PACKAGE') {
    return trafficBytes ? `${trafficFormat.format(trafficBytes / gigabytes)} ГБ для белых списков` : 'Пакет трафика для белых списков';
  }
  return kind === 'DEVICE_ADDON' ? 'Дополнительные устройства' : 'Подписка';
}
