import { Button, Input, Label } from '@graphite/ui';
import { useId, useState } from 'react';

export function SubscriptionLink({ url, primary = false }: { url: string; primary?: boolean }) {
  const id = useId();
  const [message, setMessage] = useState('');

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setMessage('Ссылка скопирована.');
    } catch {
      setMessage('Не удалось скопировать ссылку. Выделите её и скопируйте вручную.');
    }
  }

  if (!primary) {
    return (
      <>
        <label>Ссылка для белых списков <input type="url" readOnly value={url} /></label>
        <button type="button" onClick={() => void copy()}>Скопировать ссылку</button>
        <p role="status">{message}</p>
      </>
    );
  }

  return (
    <div className="grid gap-3">
      <Label htmlFor={id}>Ссылка подписки</Label>
      <Input id={id} type="url" readOnly value={url} className="h-action" />
      <Button type="button" onClick={() => void copy()} className="h-action">
        Скопировать основную ссылку
      </Button>
      <p className={message ? 'm-0 text-muted-foreground' : 'sr-only'} role="status">{message}</p>
    </div>
  );
}
