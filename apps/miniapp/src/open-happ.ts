import { happImportLink } from './setup-state';

const fragment = window.location.hash.slice(1);
window.history.replaceState(null, '', window.location.pathname);

const link = document.querySelector<HTMLAnchorElement>('#open-happ');
const status = document.getElementById('import-status');
let url: string | null = null;
try {
  url = happImportLink(decodeURIComponent(fragment));
} catch {
  // A malformed fragment cannot contain a subscription link.
}

if (link && url) {
  link.href = url;
  link.hidden = false;
} else if (status) {
  status.textContent = 'Ссылка недоступна. Вернитесь в Graphite и откройте её снова.';
}
