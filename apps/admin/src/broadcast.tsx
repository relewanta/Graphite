import { useEffect, useRef, useState } from 'react';
import { errorText, formattedDate } from './api.js';
import type { Campaign, Request } from './api.js';

type Span = { type: 'bold' | 'italic' | 'text_link'; offset: number; length: number; url?: string };
type Button = { label: string; type: 'miniapp' | 'link'; url: string };

export function Broadcast({ request }: { request: Request }) {
  const [text, setText] = useState('');
  const [entities, setEntities] = useState<Span[]>([]);
  const [buttons, setButtons] = useState<Button[]>([]);
  const [media, setMedia] = useState<File | null>(null);
  const [audience, setAudience] = useState<'all' | 'active'>('all');
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draft = useRef<string | null>(null);
  const saved = useRef(false);
  const launched = useRef(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const count = [...text].length;
  const limit = media ? 1_024 : 4_096;
  const locked = launched.current;

  useEffect(() => {
    void request<Campaign[]>('broadcasts').then(setCampaigns).catch((issue) => setError(errorText(issue)));
  }, [request]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    const refresh = async () => {
      try {
        const next = await request<Campaign>(`broadcasts/${selected}`);
        if (active) setCampaign(next);
      } catch (issue) {
        if (active) setError(errorText(issue));
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 2_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [request, selected]);

  function changed() {
    draft.current = null;
    saved.current = false;
    launched.current = false;
    setError('');
  }

  function edit(value: string) {
    changed();
    let prefix = 0;
    while (prefix < text.length && prefix < value.length && text[prefix] === value[prefix]) prefix++;
    let suffix = 0;
    while (suffix < text.length - prefix && suffix < value.length - prefix &&
      text[text.length - suffix - 1] === value[value.length - suffix - 1]) suffix++;
    setEntities((previous) => previous.flatMap((span) => {
      if (span.offset + span.length <= prefix) return [span];
      if (span.offset >= text.length - suffix) return [{ ...span, offset: span.offset + value.length - text.length }];
      return [];
    }));
    setText(value);
  }

  function format(type: Span['type']) {
    const input = editor.current;
    if (!input || input.selectionStart === input.selectionEnd) {
      setError('Сначала выделите текст.');
      return;
    }
    const offset = input.selectionStart;
    const length = input.selectionEnd - offset;
    const matching = entities.some((span) => span.type === type && span.offset === offset && span.length === length);
    const url = type === 'text_link' && !matching ? window.prompt('HTTPS-ссылка') : undefined;
    if (url === null) return;
    changed();
    if (matching) setEntities(entities.filter((span) => !(span.type === type && span.offset === offset && span.length === length)));
    else setEntities([...entities, { type, offset, length, url }]);
    input.focus();
    input.setSelectionRange(offset, offset + length);
  }

  async function send(action: 'test' | 'launch') {
    if (count > limit || (!media && !text.trim())) {
      setError(`Введите текст в пределах ${limit} символов.`);
      return;
    }
    if (media && media.size > ((/\.mp4$/i.test(media.name) || media.type === 'video/mp4') ? 50_000_000 : 10_000_000)) {
      setError('Файл превышает лимит загрузки.');
      return;
    }
    if (action === 'launch') {
      const group = audience === 'active' ? 'пользователям с активной подпиской' : 'всем получателям';
      const copy = media && (campaign?.id !== draft.current || !campaign?.fileId)
        ? ' Сначала бот отправит вам копию с вложением.' : '';
      if (!window.confirm(`Разослать сообщение ${group}?${copy}`)) return;
    }
    setBusy(true);
    setError('');
    try {
      const id = draft.current ?? crypto.randomUUID();
      if (!saved.current) {
        draft.current = id;
        const form = new FormData();
        form.set('details', JSON.stringify({ text, entities, buttons }));
        if (media) form.set('media', media);
        await request(`broadcasts/${id}`, 'POST', form);
        saved.current = true;
      }
      const updated = await request<Campaign>(`broadcasts/${id}/${action}`, 'POST', { audience, confirmed: true });
      launched.current = !!updated.launchedAt;
      setCampaign(updated);
      setSelected(id);
      setCampaigns(await request<Campaign[]>('broadcasts'));
    } catch (issue) {
      // Keep the operation ID after a possibly successful upload or launch.
      setError(errorText(issue));
    } finally {
      setBusy(false);
    }
  }

  function editButton(index: number, patch: Partial<Button>) {
    changed();
    setButtons(buttons.map((button, position) => position === index ? { ...button, ...patch } : button));
  }

  function reset() {
    changed();
    setText('');
    setEntities([]);
    setButtons([]);
    setMedia(null);
    const input = document.getElementById('broadcast-media');
    if (input instanceof HTMLInputElement) input.value = '';
  }

  return <section aria-labelledby="broadcast-title">
    <h2 id="broadcast-title">Рассылки</h2>
    <form onSubmit={(event) => { event.preventDefault(); void send('launch'); }}>
      <fieldset disabled={busy || locked}>
        <legend>Сообщение</legend>
        <label htmlFor="broadcast-text">Текст</label>
        <textarea id="broadcast-text" ref={editor} value={text} rows={7} onChange={(event) => edit(event.target.value)} />
        <p>{count} / {limit} символов</p>
        <div>
          <button type="button" onClick={() => format('bold')}>Жирный</button>
          <button type="button" onClick={() => format('italic')}>Курсив</button>
          <button type="button" onClick={() => format('text_link')}>Ссылка</button>
        </div>
        {!!entities.length && <ul aria-label="Форматирование">{entities.map((span, index) => <li key={index}>
          {span.type === 'bold' ? 'Жирный' : span.type === 'italic' ? 'Курсив' : 'Ссылка'} · {text.slice(span.offset, span.offset + span.length)}
          {' '}<button type="button" onClick={() => {
            changed();
            setEntities(entities.filter((_, position) => position !== index));
          }}>Снять форматирование</button>
        </li>)}</ul>}
        <label>Фото или видео <input id="broadcast-media" type="file" accept="image/jpeg,image/png,video/mp4"
          onChange={(event) => { changed(); setMedia(event.target.files?.[0] ?? null); }} /></label>
        {media && <button type="button" onClick={() => {
          changed();
          setMedia(null);
          const input = document.getElementById('broadcast-media');
          if (input instanceof HTMLInputElement) input.value = '';
        }}>Убрать вложение</button>}
        {buttons.map((button, index) => <fieldset key={index}>
          <legend>Кнопка</legend>
          <label>Подпись <input value={button.label} maxLength={64} required
            onChange={(event) => editButton(index, { label: event.target.value })} /></label>
          <label>Действие <select value={button.type} onChange={(event) => editButton(index, {
            type: event.target.value === 'link' ? 'link' : 'miniapp',
          })}><option value="miniapp">Открыть miniapp</option><option value="link">Открыть ссылку</option></select></label>
          {button.type === 'link' && <label>HTTPS-ссылка <input type="url" required value={button.url}
            onChange={(event) => editButton(index, { url: event.target.value })} /></label>}
          <button type="button" onClick={() => { changed(); setButtons(buttons.filter((_, position) => position !== index)); }}>Убрать кнопку</button>
        </fieldset>)}
        {buttons.length < 3 && <button type="button" onClick={() => {
          changed(); setButtons([...buttons, { label: '', type: 'miniapp', url: '' }]);
        }}>Добавить кнопку</button>}
        <label>Получатели <select value={audience} onChange={(event) => setAudience(event.target.value === 'active' ? 'active' : 'all')}>
          <option value="all">Все</option><option value="active">С активной подпиской</option>
        </select></label>
        <button type="button" onClick={(event) => {
          if (event.currentTarget.form?.reportValidity()) void send('test');
        }}>Отправить мне</button>
        <button>Разослать</button>
      </fieldset>
    </form>
    {locked && <button onClick={reset}>Новое сообщение</button>}
    {error && <p role="alert">{error}</p>}
    {!!campaigns.length && <label>Кампания <select value={selected} onChange={(event) => {
      setCampaign(null);
      setSelected(event.target.value);
    }}>
      <option value="">Выберите кампанию</option>
      {campaigns.map((item) => <option key={item.id} value={item.id}>
        {formattedDate(item.createdAt)} · {item.launchedAt ? 'Рассылка' : 'Черновик'}
      </option>)}
    </select></label>}
    {campaign && <section aria-label="Ход рассылки" aria-live="polite">
      {campaign.testState === 'PENDING' && <p>Пробная отправка в очереди.</p>}
      {campaign.testState === 'SENT' && <p>Копия отправлена в личный чат.</p>}
      {campaign.testState === 'FAILED' && <p>Telegram отклонил пробную отправку.</p>}
      {campaign.testState === 'UNKNOWN' && <p>Пробная отправка началась. Если подтверждение не появится, проверьте личный чат.</p>}
      {campaign.launchedAt && <>
        <dl>
          <dt>В очереди</dt><dd>{campaign.pending}</dd>
          <dt>Отправлено</dt><dd>{campaign.sent}</dd>
          <dt>Не доставлено</dt><dd>{campaign.failed}</dd>
          <dt>Статус неизвестен</dt><dd>{campaign.unknown}</dd>
        </dl>
        {campaign.mediaType && !campaign.fileId && campaign.testState === 'FAILED' && <button disabled={busy} onClick={() => {
          setBusy(true);
          void request<Campaign>(`broadcasts/${campaign.id}/test`, 'POST').then(setCampaign)
            .catch((issue) => setError(errorText(issue))).finally(() => setBusy(false));
        }}>Повторить отправку копии</button>}
      </>}
    </section>}
  </section>;
}
