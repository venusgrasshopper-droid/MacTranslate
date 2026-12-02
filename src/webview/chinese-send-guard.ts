// Hard rule: no account logged in through MacTranslate may send anything that
// contains Chinese. This runs in every service page before the page's own
// scripts, so its listeners come first. Where MacTranslate's translate-then-
// send bridge runs (it marks <html data-mactranslate-bridge>), the plain Enter
// and the send button of the composer it marks are left to it: it replaces the
// Chinese with the translation and blocks any send that still has Chinese.

const HAN = /[㐀-䶿一-鿿豈-﫿]/u;
const EDITABLE =
  'textarea,input,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]';
const SEND_WORDS = /send|发送|傳送|送出|发出/i;

const textOf = (element: Element): string =>
  element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
    ? element.value
    : (element as HTMLElement).innerText || element.textContent || '';

const labelOf = (element: Element): string =>
  [
    'aria-label',
    'title',
    'placeholder',
    'data-placeholder',
    'data-icon',
    'data-tid',
    'data-testid',
  ]
    .map(name => element.getAttribute(name) || '')
    .join(' ');

const isSearchField = (element: Element): boolean =>
  element.matches('input[type="search"],[role="searchbox"]') ||
  /search|搜索|搜尋/i.test(labelOf(element));

const editableOf = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target.closest(EDITABLE) : null;

const hasChinese = (element: Element | null): boolean =>
  Boolean(element) &&
  !isSearchField(element as Element) &&
  HAN.test(textOf(element as Element));

const bridgeActive = () =>
  document.documentElement?.dataset.mactranslateBridge === '1';

const warn = (near: Element | null) => {
  if (!document.body) return;
  document.querySelector('.mactranslate-chinese-blocked')?.remove();
  const rect = near?.getBoundingClientRect();
  const note = document.createElement('div');
  note.className = 'mactranslate-chinese-blocked';
  note.textContent = '内容含中文，禁止发送';
  note.style.cssText =
    'position:fixed;z-index:2147483647;padding:4px 10px;border-radius:6px;background:#ff3b30;color:#fff;font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;pointer-events:none;';
  note.style.left = `${Math.max(8, rect?.left || 8)}px`;
  note.style.top = `${Math.max(8, (rect?.top || 40) - 30)}px`;
  document.body.append(note);
  setTimeout(() => note.remove(), 3000);
};

const blockEvent = (event: Event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
};

// Enter in any field holding Chinese sends nothing. Shift+Enter (new line) and
// the Enter that ends an IME composition are left alone.
const onEnter = (event: KeyboardEvent) => {
  if (event.key !== 'Enter' || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  const field = editableOf(event.target);
  if (!hasChinese(field)) return;
  const plain = !event.altKey && !event.ctrlKey && !event.metaKey;
  if (
    plain &&
    bridgeActive() &&
    field?.closest('[data-mactranslate-composer="1"]')
  ) {
    return;
  }
  blockEvent(event);
  if (event.type === 'keydown') warn(field);
};

const visibleChineseField = (scope: ParentNode): Element | null =>
  [...scope.querySelectorAll(EDITABLE)].find(
    element => element.getClientRects().length > 0 && hasChinese(element),
  ) || null;

// A send button pressed while a field holds Chinese sends nothing.
const SEND_CONTROL = 'button,[role="button"],a,input[type="submit"],span[data-icon],div[aria-label]';
const onPress = (event: Event) => {
  const control =
    event.target instanceof Element
      ? event.target.closest(SEND_CONTROL)
      : null;
  if (!control) return;
  const name = `${labelOf(control)} ${String((control as HTMLElement).className || '')} ${
    (control.textContent || '').length <= 20 ? control.textContent : ''
  }`;
  if (!SEND_WORDS.test(name)) return;
  const scope =
    control.closest('[role="dialog"],[aria-modal="true"],form') || document;
  const field = visibleChineseField(scope) || visibleChineseField(document);
  if (!field) return;
  if (
    bridgeActive() &&
    control.closest('[data-mactranslate-send="1"]') &&
    field.closest('[data-mactranslate-composer="1"]')
  ) {
    return;
  }
  blockEvent(event);
  if (event.type === 'click') warn(field);
};

const onSubmit = (event: Event) => {
  const form = event.target instanceof HTMLFormElement ? event.target : null;
  const field = form ? visibleChineseField(form) : null;
  if (!field) return;
  blockEvent(event);
  warn(field);
};

for (const type of ['keydown', 'keypress', 'keyup'] as const) {
  window.addEventListener(type, onEnter, true);
}
for (const type of [
  'pointerdown',
  'mousedown',
  'pointerup',
  'mouseup',
  'click',
] as const) {
  window.addEventListener(type, onPress, true);
}
window.addEventListener('submit', onSubmit, true);

export {};
