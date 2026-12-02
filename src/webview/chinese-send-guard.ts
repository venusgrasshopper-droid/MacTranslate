// Hard rule: no account logged in through MacTranslate may send anything that
// contains Chinese. This runs in every service page before the page's own
// scripts, so its listeners come first. Where MacTranslate's translate-then-
// send bridge runs (it marks <html data-mactranslate-bridge>), the plain Enter
// and the send button of the composer it marks are left to it: it replaces the
// Chinese with the translation and blocks any send that still has Chinese.

// Han characters plus Chinese punctuation, full-width forms and radicals.
const HAN =
  /[\u2E80-\u2FDF\u3000-\u303F\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u;
const EDITABLE =
  'textarea,input,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]';
// "send" as a word (send, send-button, Send message), not sender/sending.
const SEND_LABEL =
  /(?:^|[^a-z])send(?:$|[^a-z])|sendbutton|sendmessage|发送|傳送|送出|发出/;
const SEND_TEXT = /^(?:send|发送|傳送|送出|发出)$/i;
// Send-menu items (Send Without Sound, Schedule Message, Send When Online…).
const SEND_MENU =
  /(?:^|[^a-z])send(?:$|[^a-z])|schedule|reminder|发送|傳送|送出|发出|定时|定時|排程|提醒/i;
// The confirm button of a message edit (Done, Save, a check mark).
const CONFIRM_TEXT = /^(?:done|save|ok|完成|保存|儲存|确定|確定)$/i;
// Check-mark icons, not the message status ticks (msg-check, msg-dblcheck).
const isConfirmIcon = (name: string) =>
  /check|accept|done/.test(name) && !/^msg-|status/.test(name);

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

const visibleFields = (scope: ParentNode): Element[] =>
  [...scope.querySelectorAll(EDITABLE)].filter(
    element =>
      element.getClientRects().length > 0 && !isSearchField(element),
  );

const visibleChineseField = (scope: ParentNode): Element | null =>
  visibleFields(scope).find(element => hasChinese(element)) || null;

// The text a send button sends: the fields in the nearest block around the
// button that has any (the composer bar, a dialog, a form).
const fieldsOfControl = (control: Element): Element[] => {
  for (let block = control.parentElement; block; block = block.parentElement) {
    const fields = visibleFields(block);
    if (fields.length > 0) return fields;
  }
  return [];
};

const isRichEditor = (element: Element) =>
  !(element instanceof HTMLInputElement) &&
  !(element instanceof HTMLTextAreaElement);

// A send button pressed (or right-clicked for its send menu) while a field
// holds Chinese sends nothing; so do send-menu items and the confirm button of
// a message edit. Clicks in text fields and on other controls (chat list,
// menus) are left alone.
const SEND_CONTROL =
  'button,[role="button"],[role="menuitem"],input[type="submit"],input[type="button"],span[data-icon]';
const onPress = (event: Event) => {
  if (editableOf(event.target)) return;
  const control =
    event.target instanceof Element
      ? event.target.closest(SEND_CONTROL)
      : null;
  if (!control) return;
  const label = `${labelOf(control)} ${String(
    (control as HTMLElement).className || '',
  )}`.toLowerCase();
  const text = (
    control instanceof HTMLInputElement ? control.value : control.textContent || ''
  ).trim();
  const icons = [control, ...control.querySelectorAll('[data-icon]')]
    .map(element => (element.getAttribute('data-icon') || '').toLowerCase())
    .filter(Boolean);
  const menuItem = control.matches('[role="menuitem"]');
  const send = menuItem
    ? SEND_MENU.test(`${label} ${text}`)
    : SEND_LABEL.test(label) || SEND_TEXT.test(text);
  const confirm =
    !menuItem &&
    (CONFIRM_TEXT.test(text) ||
      CONFIRM_TEXT.test(control.getAttribute('aria-label') || '') ||
      icons.some(name => isConfirmIcon(name)) ||
      /accept/.test(String((control as HTMLElement).className || '')));
  if (!send && !confirm) return;
  // A menu floats away from its composer: any field on the page counts.
  const fields = (
    menuItem ? visibleFields(document) : fieldsOfControl(control)
  ).filter(element => hasChinese(element));
  // A confirm button only counts next to a message editor, not a name field.
  const field = (send ? fields : fields.filter(isRichEditor))[0] || null;
  if (!field) return;
  if (
    event.type !== 'contextmenu' &&
    bridgeActive() &&
    control.closest('[data-mactranslate-send="1"]') &&
    field.closest('[data-mactranslate-composer="1"]')
  ) {
    return;
  }
  blockEvent(event);
  if (event.type === 'click' || event.type === 'contextmenu') warn(field);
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
  'contextmenu',
] as const) {
  window.addEventListener(type, onPress, true);
}
window.addEventListener('submit', onSubmit, true);

export {};
