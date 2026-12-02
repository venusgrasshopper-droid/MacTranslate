// Hard rule: no account logged in through MacTranslate may send anything that
// contains Chinese: messages, captions, edits, forwards, quotes, names, file
// names. This runs in every service page before the page's own scripts, so
// its listeners come first (Signal gets it injected by the bridge). Where
// MacTranslate's translate-then-send bridge runs (it marks
// <html data-mactranslate-bridge>), the plain Enter and the send button of the
// composer it marks are left to it: it replaces the Chinese with the
// translation and blocks any send that still has Chinese.

// Han characters plus Chinese punctuation, full-width forms and radicals.
const HAN =
  /[⺀-⿟　-〿㄀-ㄯㆠ-ㆿ㐀-䶿一-鿿豈-﫿︰-﹏＀-￯\u{20000}-\u{2FA1F}]/u;
const EDITABLE =
  'textarea,input,[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]';
// "send" as a word (send, send-button, Send message), not sender/sending.
const SEND_LABEL =
  /(?:^|[^a-z])send(?:$|[^a-z])|sendbutton|sendmessage|发送|傳送|送出|发出/;
const SEND_TEXT = /^(?:send|发送|傳送|送出|发出)$/i;
// Send-menu items (Send Without Sound, Schedule Message, Send When Online…).
const SEND_MENU =
  /(?:^|[^a-z])send(?:$|[^a-z])|schedule|reminder|发送|傳送|送出|发出|定时|定時|排程|提醒/i;
const FORWARD = /forward|转发|轉發|转寄|轉寄/i;
// Buttons that save or create what was typed: Save, Done, Create Group, Next…
const CONFIRM =
  /^(?:(?:done|save|ok|create|next|continue|apply|submit|confirm|update)\b|add$|完成|保存|儲存|确定|確定|创建|建立|下一步|继续|繼續|提交|应用|應用|更新|添加|新增)/i;
// Check-mark icons, not the message status ticks (msg-check, msg-dblcheck).
const isConfirmIcon = (name: string) =>
  /check|accept|done/.test(name) && !/^msg-|status/.test(name);

// Messages (WhatsApp, Telegram, Teams, Signal) and the part that is their text.
const ROW =
  '.Message[data-message-id],[data-message-id][role="listitem"],div[data-mid],[data-tid="chat-pane-message"],[data-tid="message-list-item"],[data-id]';
const DIALOG_BODY = [
  '.text-content',
  '.module-message__text',
  '[id^="content-"]',
  '[data-tid="message-content"]',
  '[data-tid="message-body"]',
  '[data-tid="bubble-text"]',
  '[data-tid^="message-content-"]',
  '[data-tid^="messageBody"]',
  '.ts-message-content',
  '.message-body',
  '.ui-chat__messagecontent',
].join(',');
const BODY = `${DIALOG_BODY},.selectable-text`;
const NOT_BODY =
  '[class*="mactranslate-"],.MessageMeta,.message-time,.message-signature,.message-replies-wrapper,.message-action-buttons-container,.message-action-buttons,.Reactions,.message-select-control,.InlineButtons,.inline-buttons,.EmbeddedMessage,button,[role="button"],[data-testid="msg-meta"],.module-message__metadata,[data-tid*="reaction" i],[data-tid*="timestamp" i],time';
// Message selection (Telegram's selected messages, a row's checked box), not
// the ticked options of a poll inside a message.
const SELECTION_MARK =
  '.Message.is-selected,[role="checkbox"][aria-checked="true"],input[type="checkbox"]:checked';
const NOT_SELECTION =
  '[class*="poll" i],[data-testid*="poll" i],[aria-label*="poll" i],[aria-label*="投票"],.message-content-wrapper,.copyable-text,[data-pre-plain-text],.module-message__text';
// Menus and popups: a press there keeps the message the menu is about.
const POPUP =
  '[role="menu"],[role="menuitem"],[role="dialog"],[role="application"],[role="listbox"],.Menu,.bubble,li';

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

const isFileInput = (element: Element) =>
  element instanceof HTMLInputElement && element.type === 'file';

const editableOf = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target.closest(EDITABLE) : null;

const hasChinese = (element: Element | null): boolean =>
  Boolean(element) &&
  !isFileInput(element as Element) &&
  !isSearchField(element as Element) &&
  HAN.test(textOf(element as Element));

const bridgeActive = () =>
  document.documentElement?.dataset.mactranslateBridge === '1';

const inOwnComposer = (field: Element | null) =>
  bridgeActive() && Boolean(field?.closest('[data-mactranslate-composer="1"]'));

const warn = (near: Element | null, message = '内容含中文，禁止发送') => {
  if (!document.body) return;
  document.querySelector('.mactranslate-chinese-blocked')?.remove();
  const rect = near?.isConnected ? near.getBoundingClientRect() : null;
  const note = document.createElement('div');
  note.className = 'mactranslate-chinese-blocked';
  note.textContent = message;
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

// The text of a message (or of a forward dialog's preview), without its time,
// buttons, quoted reply and our own translation.
const messageText = (scope: Element, selector = BODY): string => {
  let bodies = [...scope.querySelectorAll(selector)];
  if (bodies.length === 0 && selector === BODY) {
    const wrapper = scope.querySelector('.message-content-wrapper');
    if (wrapper) bodies = [wrapper];
  }
  bodies = bodies.filter(
    body => !bodies.some(other => other !== body && other.contains(body)),
  );
  return bodies
    .map(body => {
      const copy = body.cloneNode(true) as Element;
      for (const extra of copy.querySelectorAll(NOT_BODY)) extra.remove();
      return copy.textContent || '';
    })
    .join('\n');
};

const rowOf = (target: EventTarget | null): Element | null =>
  target instanceof Element ? target.closest(ROW) : null;

// The message a menu or action button is about: the one right-clicked or
// pressed, or, for a toolbar floating outside it, the one under the pointer.
let hoverRow: Element | null = null;
let menuRowChinese = false;
let menuRowAt = 0;
const noteRow = (event: Event) => {
  const row = rowOf(event.target);
  if (!row && event.target instanceof Element && event.target.closest(POPUP)) {
    return;
  }
  const subject = row || hoverRow;
  menuRowChinese = subject ? HAN.test(messageText(subject)) : false;
  menuRowAt = Date.now();
};
const onHover = (event: Event) => {
  const row = rowOf(event.target);
  if (row) hoverRow = row;
};

const selectedRows = (): Element[] => {
  const rows = new Set<Element>();
  for (const mark of document.querySelectorAll(SELECTION_MARK)) {
    if (!mark.matches('.Message') && mark.closest(NOT_SELECTION)) continue;
    const row = mark.closest(ROW);
    if (row) rows.add(row);
  }
  return [...rows];
};

const selectedChinese = () =>
  selectedRows().some(row => HAN.test(messageText(row)));

// Messages about to be forwarded: the selected ones, else the menu's message.
const forwardChinese = () => {
  const selected = selectedRows();
  if (selected.length > 0) {
    return selected.some(row => HAN.test(messageText(row)));
  }
  return menuRowChinese && Date.now() - menuRowAt < 10 * 60 * 1000;
};

// Telegram: a quote, or a forward, waiting above the composer.
const attachedChinese = (near: Element | null): Element | null => {
  const scope = near?.closest('.Composer') || document;
  return (
    [
      ...scope.querySelectorAll(
        '.EmbeddedMessage.is-quote .message-text,.EmbeddedMessage.is-input-forward .message-text',
      ),
    ].find(text => HAN.test(text.textContent || '')) || null
  );
};

const visibleFields = (scope: ParentNode): Element[] =>
  [...scope.querySelectorAll(EDITABLE)].filter(
    element =>
      element.getClientRects().length > 0 &&
      !isSearchField(element) &&
      !isFileInput(element),
  );

const visibleChineseField = (scope: ParentNode): Element | null =>
  visibleFields(scope).find(element => hasChinese(element)) || null;

// The text a button sends or saves: the fields in the nearest block around the
// button that has any (the composer bar, a dialog, a form).
const fieldsOfControl = (control: Element): Element[] => {
  for (let block = control.parentElement; block; block = block.parentElement) {
    const fields = visibleFields(block);
    if (fields.length > 0) return fields;
  }
  return [];
};

const FORWARD_NOTE = '消息含中文，禁止转发';
const ATTACHED_NOTE = '引用或转发的内容含中文，禁止发送';

// Enter in any field holding Chinese sends nothing; nor does Enter while a
// Chinese quote/forward waits, or in a forward dialog while Chinese messages
// are selected. Shift+Enter (new line) and the Enter that ends an IME
// composition are left alone.
const onEnter = (event: KeyboardEvent) => {
  if (event.key !== 'Enter' || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  const field = editableOf(event.target);
  if (!field || isSearchField(field)) return;
  const note = (message?: string) => {
    blockEvent(event);
    if (event.type === 'keydown') warn(field, message);
  };
  if (
    field.closest('.Composer,[role="dialog"],[aria-modal="true"]') &&
    attachedChinese(field)
  ) {
    note(ATTACHED_NOTE);
    return;
  }
  if (!inOwnComposer(field) && !field.closest('.Composer') && selectedChinese()) {
    note(FORWARD_NOTE);
    return;
  }
  if (!hasChinese(field)) return;
  const plain = !event.altKey && !event.ctrlKey && !event.metaKey;
  if (plain && inOwnComposer(field)) return;
  note();
};

// Buttons: send (or right-click for the send menu), send-menu items, forward,
// and save/done/create buttons are blocked while what they would send holds
// Chinese. Clicks in text fields and on other controls are left alone.
const SEND_CONTROL =
  'button,[role="button"],[role="menuitem"],input[type="submit"],input[type="button"],span[data-icon]';
const onPress = (event: Event) => {
  if (editableOf(event.target)) return;
  const control =
    event.target instanceof Element ? event.target.closest(SEND_CONTROL) : null;
  if (!control) return;
  const className = String((control as HTMLElement).className || '');
  const label = `${labelOf(control)} ${className}`.toLowerCase();
  const fullText = (
    control instanceof HTMLInputElement
      ? control.value
      : control.textContent || ''
  ).trim();
  // Long text is a chat row or a message, not a button caption.
  const text = fullText.length <= 40 ? fullText : '';
  const icons = [control, ...control.querySelectorAll('[data-icon]')]
    .map(element => (element.getAttribute('data-icon') || '').toLowerCase())
    .filter(Boolean);
  const menuItem = control.matches('[role="menuitem"]');
  const block = (near: Element | null, message?: string) => {
    blockEvent(event);
    if (event.type === 'click' || event.type === 'contextmenu') {
      warn(near, message);
    }
  };

  const forward =
    FORWARD.test(`${labelOf(control)} ${text}`) ||
    icons.some(name => name.includes('forward'));
  if (forward && forwardChinese()) {
    block(control, FORWARD_NOTE);
    return;
  }

  const send = menuItem
    ? SEND_MENU.test(`${label} ${text}`)
    : SEND_LABEL.test(label) || SEND_TEXT.test(text);
  const confirm =
    !menuItem &&
    (CONFIRM.test(text) ||
      CONFIRM.test((control.getAttribute('aria-label') || '').trim()) ||
      CONFIRM.test((control.getAttribute('title') || '').trim()) ||
      icons.some(name => isConfirmIcon(name)) ||
      /accept/.test(className));
  if (!send && !confirm && !forward) return;
  const ownSend = Boolean(control.closest('[data-mactranslate-send="1"]'));

  if (send || forward) {
    const attached = attachedChinese(control);
    if (attached) {
      block(attached, ATTACHED_NOTE);
      return;
    }
    if (!ownSend && selectedChinese()) {
      block(control, FORWARD_NOTE);
      return;
    }
    // A forward dialog showing the message it forwards.
    const dialog = control.closest('[role="dialog"],[aria-modal="true"]');
    if (dialog && HAN.test(messageText(dialog, DIALOG_BODY))) {
      block(control, FORWARD_NOTE);
      return;
    }
  }

  // A menu floats away from its composer: any field on the page counts.
  const fields = (
    menuItem ? visibleFields(document) : fieldsOfControl(control)
  ).filter(element => hasChinese(element));
  // Save/Done/check next to the main composer is the bridge's business.
  const field =
    (send || forward
      ? fields
      : fields.filter(element => !inOwnComposer(element)))[0] || null;
  if (!field) return;
  // Our own send button (also in Telegram's forward state) goes to the
  // translate-then-send flow.
  if (
    (send || forward) &&
    event.type !== 'contextmenu' &&
    ownSend &&
    inOwnComposer(field)
  ) {
    return;
  }
  block(field);
};

const onSubmit = (event: Event) => {
  const form = event.target instanceof HTMLFormElement ? event.target : null;
  const field = form ? visibleChineseField(form) : null;
  if (!field) return;
  blockEvent(event);
  warn(field);
};

// Files whose names hold Chinese are not attached (picked, dropped or pasted).
const FILE_NOTE = '文件名含中文，禁止发送';
const chineseFile = (files: FileList | null | undefined) =>
  [...(files || [])].some(file => HAN.test(file.name));
const onFileChange = (event: Event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.type !== 'file') return;
  if (!chineseFile(input.files)) return;
  blockEvent(event);
  input.value = '';
  warn(input.isConnected ? input : null, FILE_NOTE);
};
const onDrop = (event: DragEvent) => {
  if (!chineseFile(event.dataTransfer?.files)) return;
  blockEvent(event);
  warn(event.target instanceof Element ? event.target : null, FILE_NOTE);
};
const onPaste = (event: ClipboardEvent) => {
  if (!chineseFile(event.clipboardData?.files)) return;
  blockEvent(event);
  warn(event.target instanceof Element ? event.target : null, FILE_NOTE);
};

const page = window as unknown as Record<string, unknown>;
if (!page.__MACTRANSLATE_PAGE_GUARD__) {
  page.__MACTRANSLATE_PAGE_GUARD__ = true;
  window.addEventListener('mouseover', onHover, true);
  for (const type of ['pointerdown', 'contextmenu'] as const) {
    window.addEventListener(type, noteRow, true);
  }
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
  window.addEventListener('change', onFileChange, true);
  window.addEventListener('drop', onDrop, true);
  window.addEventListener('paste', onPaste, true);
}

export {};
