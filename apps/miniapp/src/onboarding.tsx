import { useState } from 'react';
import { onboardingStories } from './setup-content';

export function Onboarding({ pending, error, canBuy, onClose }: {
  pending: boolean;
  error: string | null;
  canBuy: boolean;
  onClose: (buy: boolean) => void;
}) {
  const [step, setStep] = useState(0);
  const last = step === onboardingStories.length - 1;
  const story = onboardingStories[step];

  return (
    <section aria-label="Знакомство с Graphite">
      <p>{step + 1} из {onboardingStories.length}</p>
      <h1>{story.title}</h1>
      <p>{story.text}</p>
      {error && <p role="alert">{error}</p>}
      {canBuy && <button type="button" disabled={pending} onClick={() => onClose(true)}>Купить подписку</button>}
      <button type="button" disabled={pending} onClick={() => onClose(false)}>Пропустить</button>
      <button type="button" disabled={pending} onClick={() => last ? onClose(false) : setStep(step + 1)}>
        {last ? 'Завершить' : 'Далее'}
      </button>
    </section>
  );
}
