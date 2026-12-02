import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Input, WebContents } from 'electron';
import {
  type GoogleSentence,
  type TranslationResult,
  translateWithGoogle,
  warmGoogleConnection,
} from '../../helpers/google-translate';
import {
  type ComposerEngine,
  getComposerEngine,
} from '../../helpers/composer-engine';
import {
  translateWithGemini,
  warmGeminiConnection,
} from '../../helpers/gemini-translate';
import {
  googleAvailable,
  translateItems,
  translateWithAlternatives,
} from '../../helpers/translate';
import {
  transcribeVoiceFile,
  type VoiceTranscription,
} from '../../helpers/macos-translation-native';

// Live translation for chat webviews: incoming messages get a translation box
// under the bubble, and the composer text is translated before it is sent.

interface ScannedMessage {
  key?: string;
  text?: string;
  hasTranslation?: boolean;
  onScreen?: boolean;
}

interface ComposerState {
  text?: string;
  direction?: string;
  isComposing?: boolean;
  translationReady?: boolean;
  pendingSend?: boolean;
  meaningRequest?: string;
  // First Enter on Chinese asks for the final (Gemini) translation; the
  // second Enter sends once it is shown.
  finalWanted?: boolean;
  finalFollow?: boolean;
  finalReady?: boolean;
}

interface ComposerApplyResult {
  applied?: boolean;
  send?: 'click' | 'keyboard' | 'enter' | false;
  outgoing?: string;
  expected?: string;
  x?: number;
  y?: number;
}

type ComposerSentence = GoogleSentence & {
  choices: Array<{ text: string; meaning: string }>;
};

type ComposerTranslation = TranslationResult & {
  engine?: string;
  sentences?: ComposerSentence[];
  // The translation that will be sent (Gemini, or Google when Gemini fails).
  final?: boolean;
  finalNote?: string;
};

interface LiveTarget {
  contents: WebContents;
  messageTimer: NodeJS.Timeout | null;
  composerTimer: NodeJS.Timeout | null;
  messageBusy: boolean;
  // Messages on screen still waiting for a translation, and texts being
  // translated now. Scanning never waits for a translation to finish.
  messageQueue: ScannedMessage[];
  inFlight: Set<string>;
  batchesInFlight: number;
  attempts: Map<string, number>;
  composerBusy: boolean;
  composerQueued: boolean;
  composerKickTimer: NodeJS.Timeout | null;
  inputListener: ((event: Electron.Event, input: Input) => void) | null;
  cache: Map<string, TranslationResult>;
  failedUntil: Map<string, number>;
  composerText: string;
  composerTextAt: number;
  finalInFlight: string;
  finalTried: string;
  finalResult: { text: string; result: ComposerTranslation } | null;
  voiceBusy: boolean;
  voiceDone: Set<string>;
}

const liveTargets = new Map<number, LiveTarget>();
// Chinese meanings of English composer sentences, shown on hover.
const sentenceMeanings = new Map<string, string>();
const SENTENCE_MEANING_LIMIT = 2000;
const meaningsInFlight = new Set<string>();
const rememberMeaning = (text: string, meaning: string) => {
  const value = meaning.trim();
  if (!value) return;
  sentenceMeanings.delete(text);
  sentenceMeanings.set(text, value);
  if (sentenceMeanings.size > SENTENCE_MEANING_LIMIT) {
    const oldest = sentenceMeanings.keys().next().value;
    if (oldest !== undefined) sentenceMeanings.delete(oldest);
  }
};
const globalTranslations = new Map<string, TranslationResult>();
const GLOBAL_TRANSLATION_LIMIT = 4000;
// Messages on screen plus one screen above and half a screen below, so the
// ones about to scroll into view are already translated.
const SCAN_LIMIT = 80;
const MESSAGE_BATCHES = 2;
const MESSAGE_BATCH_TEXTS = 20;
const MESSAGE_BATCH_CHARS = 5000;
// A request that takes longer frees its place; its messages are retried.
const MESSAGE_BATCH_TIMEOUT_MS = 20_000;
const RETRY_FIRST_MS = 3000;
const RETRY_MAX_MS = 60_000;
const MESSAGE_POLL_MS = 650;
const COMPOSER_POLL_MS = 16;
const COMPOSER_KICK_DELAY_MS = 0;
// Wait until typing pauses before asking Google, so it is not hit per keystroke.
const COMPOSER_SETTLE_MS = 250;
// Gemini: once its translation is shown, an edit of the Chinese is translated
// again by itself after typing pauses this long.
const FINAL_FOLLOW_SETTLE_MS = 1000;

const translatableText = (value: string): boolean => {
  const text = value.trim();
  if (!text || text.length > 20_000) return false;
  return /[A-Za-z\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u.test(text);
};

const rememberGlobal = (text: string, result: TranslationResult) => {
  globalTranslations.delete(text);
  globalTranslations.set(text, result);
  if (globalTranslations.size <= GLOBAL_TRANSLATION_LIMIT) return;
  const oldest = globalTranslations.keys().next().value;
  if (oldest) globalTranslations.delete(oldest);
};

const scanScript = (service: string) => String.raw`
(() => {
  const service=${JSON.stringify(service)};
  const LIMIT=${SCAN_LIMIT};
  if(document.visibilityState==='hidden')return [];
  const clean=value=>String(value??'')
    .replace(/\u200b/g,'')
    .replace(/\u00a0/g,' ')
    .replace(/\r\n?/g,'\n')
    .replace(/\n{3,}/g,'\n\n')
    .trim();
  const visible=node=>{
    if(!node?.isConnected)return false;
    const rect=node.getBoundingClientRect?.();
    return Boolean(rect&&rect.width>0&&rect.height>0&&rect.bottom>=0&&rect.top<=innerHeight);
  };
  const near=node=>{
    if(!node?.isConnected)return false;
    const rect=node.getBoundingClientRect?.();
    return Boolean(rect&&rect.width>0&&rect.height>0&&rect.bottom>=-innerHeight&&rect.top<=innerHeight*1.5);
  };
  const textFrom=(source,removeSelectors=[])=>{
    if(!source)return '';
    const clone=source.cloneNode(true);
    for(const selector of ['.mactranslate-live-translation',...removeSelectors]){
      for(const node of clone.querySelectorAll?.(selector)||[])node.remove();
    }
    for(const image of clone.querySelectorAll?.('img[alt]')||[])image.replaceWith(document.createTextNode(image.getAttribute('alt')||''));
    for(const br of clone.querySelectorAll?.('br')||[])br.replaceWith(document.createTextNode('\n'));
    return clean(clone.innerText||clone.textContent);
  };
  const result=[];
  const push=(row,key,text,direction)=>{
    if(!row||!near(row)||!text||!key)return;
    result.push({
      onScreen:visible(row),
      key:clean(key).slice(0,4096),
      text:clean(text).slice(0,20000),
      direction:direction==='outgoing'?'outgoing':'incoming',
      hasTranslation:[...(row.querySelectorAll?.('.mactranslate-live-translation')||[])].some(box=>box.dataset.mactranslateSource===clean(text).slice(0,20000)&&box.dataset.mactranslateOk==='1'),
    });
  };

  if(service==='telegram'){
    const rows=[...document.querySelectorAll('.Message.message-list-item[data-message-id]')].filter(near).slice(-LIMIT);
    for(const row of rows){
      const source=row.querySelector('.text-content')||row.querySelector('.message-content-wrapper');
      const text=textFrom(source,['.MessageMeta','.message-time','.message-signature','.message-replies-wrapper','.message-action-buttons-container','.message-action-buttons','.Reactions','.message-select-control','.InlineButtons','.inline-buttons','button']);
      const id=clean(row.getAttribute('data-message-id')||row.dataset?.messageId);
      push(row,'id:'+id,text,row.classList.contains('own')?'outgoing':'incoming');
    }
  } else if(service==='signal'){
    const rows=[...document.querySelectorAll('[data-message-id][role="listitem"]')].filter(near).slice(-LIMIT);
    for(const row of rows){
      const message=row.querySelector('.module-message');
      const source=message?.querySelector('.module-message__text');
      const text=textFrom(source,['.module-message__metadata','[class*="module-message__metadata"]','button','[role="button"]']);
      const id=clean(row.getAttribute('data-message-id'));
      push(row,'id:'+id,text,message?.classList.contains('module-message--outgoing')?'outgoing':'incoming');
    }
  } else if(service==='teams'){
    const selector=['[data-tid="chat-pane-message"]','[data-tid="message-list-item"]','[data-tid="message-group-container"]','div[role="listitem"]','div[data-tid^="message-"]','div[data-mid]'].join(',');
    const sourceSelectors=['[id^="message-body-"] [id^="content-"]','[id^="content-"]','[data-tid="message-content"]','[data-tid="message-body"]','[data-tid="bubble-text"]','[data-tid^="message-content-"]','[data-tid^="messageBody"]','[role="document"]','.ts-message-content','.message-body','.ui-chat__messagecontent'];
    const rows=[...document.querySelectorAll(selector)].filter(near).slice(-LIMIT);
    for(const row of rows){
      let source=null;
      for(const sourceSelector of sourceSelectors){source=row.querySelector(sourceSelector);if(source)break;}
      const text=textFrom(source,['button','[role="button"]','[data-tid*="reaction" i]','[data-tid*="timestamp" i]','time']);
      const mid=clean(row.getAttribute('data-mid'));
      const idNode=row.querySelector('[id^="message-body-"],[id^="content-"],[id^="timestamp-"],[id^="author-"]');
      const raw=clean(mid||idNode?.id||row.id||'');
      const id=clean(raw.replace(/^(?:message-body-|content-|timestamp-|author-)/,''));
      push(row,'id:'+(id||text.slice(0,200)),text,row.matches('[data-is-self="true"],.own')||Boolean(row.querySelector('[data-is-self="true"]'))?'outgoing':'incoming');
    }
  } else if(service==='whatsapp'){
    const nodes=[...document.querySelectorAll('[data-pre-plain-text]')].filter(near).slice(-LIMIT);
    for(const node of nodes){
      const row=node.closest('[data-id],[role="row"],.message-in,.message-out')||node;
      const source=node.querySelector('.selectable-text.copyable-text')||node.querySelector('.selectable-text')||node;
      const text=textFrom(source,['.mactranslate-live-translation','button','[role="button"]','[data-testid="msg-meta"]']);
      const dataId=clean(row.getAttribute?.('data-id'));
      const pre=clean(node.getAttribute('data-pre-plain-text'));
      const direction=row.classList?.contains('message-out')||Boolean(row.querySelector?.('.message-out'))?'outgoing':'incoming';
      push(row,dataId?'id:'+dataId:'wa:'+pre+'\u001f'+text.slice(0,300),text,direction);
    }
  }

  const dedupe=new Map();
  for(const item of result)dedupe.set(item.key,item);
  return [...dedupe.values()].slice(-LIMIT);
})()
`;

// Puts translations under their messages, all in one call so a list that
// re-creates its rows gets every translation back at once.
const applyScript = (
  service: string,
  items: Array<{ wanted: ScannedMessage; translated: TranslationResult }>,
) => String.raw`
(() => {
  const service=${JSON.stringify(service)};
  const items=${JSON.stringify(items)};
  const clean=value=>String(value??'').replace(/\u200b/g,'').replace(/\u00a0/g,' ').replace(/\r\n?/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  const cssEscape=value=>globalThis.CSS?.escape?CSS.escape(value):String(value).replace(/["\\]/g,'\\$&');
  const visible=node=>{const r=node?.getBoundingClientRect?.();return Boolean(r&&r.width>0&&r.height>0&&r.bottom>=-innerHeight&&r.top<=innerHeight*1.5);};
  const textFrom=source=>{
    if(!source)return '';
    const clone=source.cloneNode(true);
    for(const node of clone.querySelectorAll?.('.mactranslate-live-translation,button,[role="button"],[data-testid="msg-meta"],time,[data-tid*="reaction" i],[data-tid*="timestamp" i]')||[])node.remove();
    for(const image of clone.querySelectorAll?.('img[alt]')||[])image.replaceWith(document.createTextNode(image.getAttribute('alt')||''));
    for(const br of clone.querySelectorAll?.('br')||[])br.replaceWith(document.createTextNode('\n'));
    return clean(clone.innerText||clone.textContent);
  };
  const applyOne=(wanted,translated)=>{
  let row=null;
  let anchor=null;
  const id=wanted.key.startsWith('id:')?wanted.key.slice(3):'';

  if(service==='telegram'&&id){
    row=document.querySelector('.Message.message-list-item[data-message-id="'+cssEscape(id)+'"]');
    anchor=row?.querySelector('.text-content')||row?.querySelector('.message-content-wrapper')||row;
  } else if(service==='signal'&&id){
    row=document.querySelector('[data-message-id="'+cssEscape(id)+'"][role="listitem"]');
    anchor=row?.querySelector('.module-message__text')||row?.querySelector('.module-message')||row;
  } else if(service==='teams'){
    if(id){
      row=document.querySelector('[data-mid="'+cssEscape(id)+'"],#message-body-'+cssEscape(id)+',#content-'+cssEscape(id));
      row=row?.closest?.('[data-tid="chat-pane-message"],div[data-mid],[data-tid="message-list-item"],div[role="listitem"],[data-tid="message-group-container"]')||row;
    }
    if(!row){
      const candidates=[...document.querySelectorAll('[data-tid="chat-pane-message"],[data-tid="message-list-item"],[data-tid="message-group-container"],div[role="listitem"],div[data-mid]')].filter(visible);
      row=candidates.reverse().find(candidate=>clean(candidate.innerText||candidate.textContent).includes(wanted.text))||null;
    }
    const selectors=['[id^="message-body-"] [id^="content-"]','[id^="content-"]','[data-tid="message-content"]','[data-tid="message-body"]','[data-tid="bubble-text"]','[role="document"]','.ts-message-content','.message-body','.ui-chat__messagecontent'];
    for(const selector of selectors){anchor=row?.querySelector?.(selector);if(anchor)break;}
    anchor=anchor||row;
  } else if(service==='whatsapp'){
    if(id)row=document.querySelector('[data-id="'+cssEscape(id)+'"]');
    if(!row){
      const candidates=[...document.querySelectorAll('[data-pre-plain-text]')].filter(visible);
      const source=candidates.reverse().find(candidate=>{
        const textNode=candidate.querySelector('.selectable-text.copyable-text')||candidate.querySelector('.selectable-text')||candidate;
        return textFrom(textNode)===wanted.text;
      });
      row=source?.closest('[data-id],[role="row"],.message-in,.message-out')||source||null;
    }
    anchor=row?.querySelector('[data-pre-plain-text] .selectable-text.copyable-text')||row?.querySelector('[data-pre-plain-text] .selectable-text')||row?.querySelector('[data-pre-plain-text]')||row;
  }

  if(!row||!anchor||!visible(row))return false;
  let box=row.querySelector('.mactranslate-live-translation[data-mactranslate-key="'+cssEscape(wanted.key)+'"]');
  if(!box){
    box=document.createElement('div');
    box.className='mactranslate-live-translation';
    box.setAttribute('data-mactranslate-key',wanted.key);
    box.style.cssText='display:block;box-sizing:border-box;margin:4px 6px 2px;padding:4px 8px;border-left:2px solid #0a84ff;border-radius:3px;background:rgba(10,132,255,.08);color:inherit;font:12px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:pre-wrap;overflow-wrap:anywhere;max-width:520px;pointer-events:none;user-select:text;';
    const label=document.createElement('div');
    label.className='mactranslate-live-translation-label';
    label.style.cssText='opacity:.58;font-size:10px;line-height:1.25;margin-bottom:2px;';
    box.appendChild(label);
    const value=document.createElement('div');
    value.className='mactranslate-live-translation-text';
    box.appendChild(value);
    try{anchor.insertAdjacentElement('afterend',box);}catch{row.appendChild(box);}
  }
  box.dataset.mactranslateSource=wanted.text;
  box.dataset.mactranslateOk=translated.status==='ok'?'1':'0';
  const label=box.querySelector('.mactranslate-live-translation-label');
  const value=box.querySelector('.mactranslate-live-translation-text');
  if(label)label.textContent=(translated.sourceLanguage||'auto')+' → '+(translated.targetLanguage||'');
  if(value)value.textContent=translated.status==='ok'?(translated.translatedText||''):(translated.message||'翻译失败');
  box.style.borderLeftColor=translated.status==='ok'?'#0a84ff':'#ff9f0a';
  return true;
  };
  const results=items.map(item=>applyOne(item.wanted,item.translated));
  // Finished translations stay in the page: when the chat list re-creates a
  // message row (scrolling back, re-rendering), its translation is put back
  // right away instead of on the next scan.
  const memory=window.__MACTRANSLATE_LIVE_MEMORY__||(window.__MACTRANSLATE_LIVE_MEMORY__=new Map());
  for(const item of items){
    if(item.translated.status!=='ok'||!String(item.wanted.key||'').startsWith('id:'))continue;
    memory.delete(item.wanted.key);
    memory.set(item.wanted.key,item);
    if(memory.size>500)memory.delete(memory.keys().next().value);
  }
  window.__MACTRANSLATE_LIVE_APPLY__=applyOne;
  const rowSelector={telegram:'.Message.message-list-item[data-message-id]',signal:'[data-message-id][role="listitem"]',teams:'div[data-mid]',whatsapp:'[data-id]'}[service];
  if(rowSelector&&!window.__MACTRANSLATE_LIVE_OBSERVER__){
    const idAttribute=service==='teams'?'data-mid':service==='whatsapp'?'data-id':'data-message-id';
    window.__MACTRANSLATE_LIVE_OBSERVER__=new MutationObserver(records=>{
      const rows=new Set();
      for(const record of records){
        for(const node of record.addedNodes){
          if(node.nodeType!==1)continue;
          const own=node.closest?.(rowSelector);
          if(own)rows.add(own);
          for(const row of node.querySelectorAll?.(rowSelector)||[])rows.add(row);
        }
      }
      const apply=window.__MACTRANSLATE_LIVE_APPLY__;
      const saved=window.__MACTRANSLATE_LIVE_MEMORY__;
      for(const row of rows){
        const item=saved?.get('id:'+clean(row.getAttribute(idAttribute)));
        if(!item||row.querySelector('.mactranslate-live-translation[data-mactranslate-ok="1"]'))continue;
        try{apply(item.wanted,item.translated);}catch{}
      }
    });
    window.__MACTRANSLATE_LIVE_OBSERVER__.observe(document.body,{childList:true,subtree:true});
  }
  return results;
})()
`;

const composerBridgeScript = (service: string, engine: ComposerEngine) =>
  String.raw`
(() => {
  const service=${JSON.stringify(service)};
  // Translation for outgoing Chinese, chosen in the app menu (发送翻译).
  const engine=${JSON.stringify(engine)};
  if(window.__MACTRANSLATE_ENGINE__!==engine){window.__MACTRANSLATE_ENGINE__=engine;window.__MACTRANSLATE_FINAL_WANTED__=null;window.__MACTRANSLATE_FINAL_FOLLOW__=false;}
  const clean=value=>String(value??'')
    .replace(/[\u200B\u200C\u200D\u2060\uFEFF]/g,'')
    .replace(/\u00a0/g,' ')
    .replace(/\r\n?/g,'\n')
    .trim();
  const isComposer=node=>Boolean(node&&node.matches?.('textarea,input,[contenteditable="true"],[contenteditable="plaintext-only"]'));
  const composer=()=>{
    const selectors=service==='telegram'
      ? ['#editable-message-text']
      : service==='signal'
        ? ['.module-composition-input .ql-editor[contenteditable="true"]','.module-composition-input [contenteditable="true"]']
        : service==='whatsapp'
          ? ['footer [contenteditable="true"][role="textbox"]','footer [contenteditable="true"]','[data-testid="conversation-compose-box-input"] [contenteditable="true"]']
          : ['[data-tid="ckeditor"] [contenteditable="true"]','[data-tid="message-compose-box"] [contenteditable="true"]','[data-tid="compose-box"] [contenteditable="true"]','form [contenteditable="true"][role="textbox"]'];
    for(const selector of selectors){const node=document.querySelector(selector);if(isComposer(node))return node;}
    const candidates=[...document.querySelectorAll('textarea,input,[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"]')]
      .filter(node=>isComposer(node)&&!node.closest?.('.mactranslate-composer-translation'))
      .filter(node=>{const r=node.getBoundingClientRect?.();const st=getComputedStyle(node);return r&&r.width>80&&r.height>16&&r.bottom>innerHeight*.45&&st.visibility!=='hidden'&&st.display!=='none';});
    candidates.sort((a,b)=>{
      const score=node=>{const r=node.getBoundingClientRect();const role=node.getAttribute?.('role')||'';const aria=(node.getAttribute?.('aria-label')||'').toLowerCase();const ph=(node.getAttribute?.('data-placeholder')||node.getAttribute?.('placeholder')||'').toLowerCase();let x=r.bottom/Math.max(1,innerHeight)*100; if(role==='textbox')x+=40; if(aria.includes('message')||aria.includes('chat')||aria.includes('type'))x+=35; if(ph.includes('message')||ph.includes('chat')||ph.includes('type'))x+=35; if(node.closest?.('footer,form,[class*=composition],[class*=compose],[data-tid*=compose],[data-testid*=compose]'))x+=45; return x;};
      return score(b)-score(a);
    });
    return candidates[0]||null;
  };
  const read=node=>clean('value' in node?node.value:(node.innerText||node.textContent));
  const directionFor=text=>{
    if(/[\u2E80-\u2FDF\u3000-\u303F\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u.test(text))return 'zh-en';
    if(/[A-Za-z]/u.test(text))return 'en-zh';
    return '';
  };
  const directionLabel=direction=>direction==='zh-en'?'中文 → English':'English → 中文';
  const sendButton=()=>{
    // Telegram's main button sends, saves an edit or sends with a forward.
    if(service==='telegram'){
      const main=composer()?.closest?.('.Composer')?.querySelector?.('button.main-button')||document.querySelector('button[data-testid="composer-main-button"]');
      if(main)return main;
    }
    const selectors=service==='telegram'
      ? ['button.Button.send','button[aria-label="Send"]','button[aria-label*="Send" i]','button[aria-label*="发送"]','.send-button']
      : service==='signal'
        ? ['.module-composition-area__send-button','button[aria-label*="Send" i]','button[aria-label*="发送"]']
        : service==='whatsapp'
          ? ['button[aria-label="Send"]','button[aria-label*="Send" i]','button[aria-label="发送"]','button[aria-label*="发送"]','span[data-icon="send"]','span[data-icon="wds-ic-send-filled"]','span[data-icon*="send"]']
          : ['button[data-tid="send-button"]','button[data-tid*="send" i]','button[aria-label*="Send" i]','button[aria-label*="发送"]'];
    for(const selector of selectors){
      const node=document.querySelector(selector);
      if(!node)continue;
      return node.matches?.('button')?node:(node.closest?.('button')||node);
    }
    return null;
  };
  // Opaque, in the chat's own colors, so messages behind it do not show through.
  const opaqueBackground=node=>{
    for(let el=node;el&&el.nodeType===1;el=el.parentElement){
      const bg=getComputedStyle(el).backgroundColor;
      const rgba=bg.match(/rgba?\(([^)]+)\)/);
      if(rgba){const parts=rgba[1].split(',').map(Number);if(parts.length===3||parts[3]===1)return bg;}
    }
    return matchMedia('(prefers-color-scheme: dark)').matches?'#1e1e1e':'#ffffff';
  };
  const positionPreview=(preview,node)=>{
    const rect=node?.getBoundingClientRect?.();
    if(!rect||rect.width<=0||rect.height<=0)return;
    preview.style.background='linear-gradient(rgba(10,132,255,.08),rgba(10,132,255,.08)),'+opaqueBackground(node);
    preview.style.color=getComputedStyle(node).color;
    const width=Math.max(220,Math.min(rect.width,innerWidth-16));
    const left=Math.max(8,Math.min(rect.left,innerWidth-width-8));
    preview.style.left=left+'px';
    preview.style.top=Math.max(8,rect.top-5)+'px';
    preview.style.width=width+'px';
    preview.style.display='block';
  };
  const ensurePreview=node=>{
    let preview=document.querySelector('.mactranslate-composer-translation');
    if(!preview?.isConnected){
      preview=document.createElement('div');
      preview.className='mactranslate-composer-translation';
      preview.style.cssText='position:fixed;box-sizing:border-box;margin:0;padding:6px 9px;border-left:2px solid #0a84ff;border-radius:4px;background:rgba(10,132,255,.08);color:inherit;font:12px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;overflow:auto;z-index:2147483647;transform:translateY(-100%);';
      const header=document.createElement('div');
      header.style.cssText='display:flex;align-items:center;gap:8px;margin-bottom:3px;';
      const label=document.createElement('div');
      label.className='mactranslate-composer-translation-label';
      label.style.cssText='opacity:.58;font-size:10px;line-height:1.25;flex:1;';
      header.appendChild(label);
      preview.appendChild(header);
      const value=document.createElement('div');
      value.className='mactranslate-composer-translation-text';
      // Read-only: a stray click or key cannot change what is sent.
      value.style.cssText='outline:none;min-height:18px;user-select:text;cursor:default;';
      preview.appendChild(value);
      (document.body||document.documentElement).appendChild(preview);
    }
    positionPreview(preview,node);
    return preview;
  };
  const updatePreview=(node,text,state='ready',direction='',replaceValue=false)=>{
    const preview=ensurePreview(node);
    if(!preview)return;
    const label=preview.querySelector('.mactranslate-composer-translation-label');
    const value=preview.querySelector('.mactranslate-composer-translation-text');
    const base=direction?directionLabel(direction):'中英自动翻译';
    const source=node?read(node):'';
    const note=preview.dataset.mactranslateFinalSource===source?preview.dataset.mactranslateFinalNote||'':'';
    if(label)label.textContent=note?base+' · '+note:base;
    if(value&&replaceValue)value.textContent=text;
  };
  // The user must have seen the translation of exactly this text before it can be sent.
  const previewShowing=(node,text)=>{
    const preview=document.querySelector('.mactranslate-composer-translation');
    return node.dataset.mactranslateTranslatedSource===text&&preview?.style.display!=='none'&&preview?.dataset.mactranslateAppliedSource===text&&Boolean(preview?.dataset.mactranslateAppliedText);
  };
  // Chinese with Gemini: the first Enter shows Gemini's translation; only a
  // shown final translation is sent by the next Enter. With Google: Google's
  // preview while typing, and Enter sends it once it shows this text.
  const finalShowing=(node,text)=>previewShowing(node,text)&&document.querySelector('.mactranslate-composer-translation')?.dataset.mactranslateFinalSource===text;
  const askFinal=(node,text,direction)=>{
    window.__MACTRANSLATE_FINAL_WANTED__=text;
    // From now on until this message is sent, edits of the Chinese are translated again by themselves.
    window.__MACTRANSLATE_FINAL_FOLLOW__=true;
    updatePreview(node,'','busy',direction,false);
    const value=document.querySelector('.mactranslate-composer-translation .mactranslate-composer-translation-text');
    if(value)value.style.opacity='.45';
  };
  const clearPreview=()=>{const preview=document.querySelector('.mactranslate-composer-translation');if(preview)preview.style.display='none';};
  const closeChoices=()=>document.querySelector('.mactranslate-choices')?.remove();
  const commitPreview=value=>{
    const preview=value.closest('.mactranslate-composer-translation');
    const active=composer();
    if(preview){
      preview.dataset.mactranslateAppliedText=clean(value.innerText||value.textContent);
      preview.dataset.mactranslateAppliedSource=active?read(active):'';
    }
    closeChoices();
    active?.focus();
  };
  // Google Translate style: the clicked sentence's alternative translations,
  // each with its Chinese meaning.
  const openChoices=(value,sentence,x,y)=>{
    closeChoices();
    if(!sentence)return;
    const choices=JSON.parse(sentence.dataset.choices||'[]');
    if(!choices.length)return;
    const current=sentence.textContent.trim();
    const popup=document.createElement('div');
    popup.className='mactranslate-choices';
    popup.__sentence=sentence;
    popup.style.cssText='position:fixed;z-index:2147483647;max-width:440px;max-height:50vh;overflow:auto;padding:4px 0;border-radius:8px;background:#fff;color:#111;box-shadow:0 6px 24px rgba(0,0,0,.25);font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';
    for(const choice of choices){
      const selected=choice.text.trim()===current;
      const item=document.createElement('div');
      item.className='mactranslate-choice';
      item.style.cssText='padding:6px 12px;cursor:pointer;'+(selected?'background:rgba(10,132,255,.10);':'');
      const english=document.createElement('div');
      english.textContent=(selected?'✓ ':'')+choice.text;
      const meaning=document.createElement('div');
      meaning.className='mactranslate-choice-meaning';
      meaning.dataset.choice=choice.text.trim();
      meaning.textContent=choice.meaning||'正在翻译…';
      meaning.style.cssText='font-size:12px;color:#666;margin-top:1px;';
      item.append(english,meaning);
      item.addEventListener('mouseenter',()=>{item.style.background='rgba(10,132,255,.16)';});
      item.addEventListener('mouseleave',()=>{item.style.background=selected?'rgba(10,132,255,.10)':'';});
      item.addEventListener('mousedown',event=>{
        event.preventDefault();
        event.stopPropagation();
        const trailing=sentence.textContent.endsWith(' ')?' ':'';
        sentence.textContent=choice.text.trim()+trailing;
        const picked=JSON.parse(sentence.dataset.choices||'[]').find(item=>item.text.trim()===choice.text.trim());
        if(picked?.meaning){sentence.dataset.meaning=picked.meaning;sentence.dataset.meaningFor=choice.text.trim();}
        commitPreview(value);
      });
      popup.appendChild(item);
    }
    (document.body||document.documentElement).appendChild(popup);
    const rect=popup.getBoundingClientRect();
    popup.style.left=Math.max(8,Math.min(x,innerWidth-rect.width-8))+'px';
    popup.style.top=(y+16+rect.height<innerHeight?y+16:Math.max(8,y-rect.height-8))+'px';
  };
  window.__MACTRANSLATE_REFRESH_CHOICES__=()=>{
    const popup=document.querySelector('.mactranslate-choices');
    if(!popup?.__sentence)return;
    const choices=JSON.parse(popup.__sentence.dataset.choices||'[]');
    for(const node of popup.querySelectorAll('.mactranslate-choice-meaning')){
      const choice=choices.find(item=>item.text.trim()===node.dataset.choice);
      if(choice?.meaning)node.textContent=choice.meaning;
    }
  };
  if(!window.__MACTRANSLATE_CHOICES_R31__){
    window.__MACTRANSLATE_CHOICES_R31__=true;
    document.addEventListener('mousedown',event=>{
      if(event.target.closest?.('.mactranslate-choices'))return;
      const value=event.target.closest?.('.mactranslate-composer-translation-text');
      if(!value){closeChoices();return;}
      const sentence=event.target.closest?.('.mactranslate-sentence');
      const {clientX,clientY}=event;
      setTimeout(()=>openChoices(value,sentence,clientX,clientY),0);
    },true);
    document.addEventListener('keydown',event=>{if(event.key==='Escape')closeChoices();},true);
  }
  // The mouse resting on an English sentence shows its Chinese meaning, so a
  // translation can be checked before sending.
  if(!window.__MACTRANSLATE_MEANING_HOVER__){
    window.__MACTRANSLATE_MEANING_HOVER__=true;
    let hovered=null;
    const hideTip=()=>{hovered=null;document.querySelector('.mactranslate-meaning')?.remove();};
    const showTip=()=>{
      const text=hovered?.isConnected?hovered.textContent.trim():'';
      if(!text||document.querySelector('.mactranslate-choices')){hideTip();return;}
      const ready=hovered.dataset.meaningFor===text&&hovered.dataset.meaning;
      if(!ready)window.__MACTRANSLATE_MEANING_REQUEST__=text;
      let tip=document.querySelector('.mactranslate-meaning');
      if(!tip){
        tip=document.createElement('div');
        tip.className='mactranslate-meaning';
        tip.style.cssText='position:fixed;z-index:2147483647;max-width:360px;padding:5px 9px;border-radius:6px;background:#202124;color:#fff;font:12px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:pre-wrap;pointer-events:none;box-shadow:0 2px 10px rgba(0,0,0,.3);';
        (document.body||document.documentElement).appendChild(tip);
      }
      tip.textContent=ready?hovered.dataset.meaning:'正在翻译…';
      const r=hovered.getBoundingClientRect();
      const t=tip.getBoundingClientRect();
      tip.style.left=Math.max(8,Math.min(r.left,innerWidth-t.width-8))+'px';
      tip.style.top=(r.top-t.height-6>=8?r.top-t.height-6:r.bottom+6)+'px';
    };
    window.__MACTRANSLATE_REFRESH_MEANING__=()=>{if(hovered)showTip();};
    document.addEventListener('mouseover',event=>{
      const sentence=event.target.closest?.('.mactranslate-composer-translation .mactranslate-sentence')||null;
      if(sentence===hovered)return;
      if(!sentence){hideTip();return;}
      hovered=sentence;
      showTip();
    },true);
    document.addEventListener('mousedown',hideTip,true);
  }
  // Hard rule: no text containing Chinese leaves through any send path
  // (captions, Cmd/Ctrl+Enter, other send buttons). The main composer's plain
  // Enter/Send goes through the translate-then-send flow instead.
  const isSearchField=field=>field.matches?.('input[type="search"],[role="searchbox"]')||/search|搜索/i.test((field.getAttribute?.('aria-label')||'')+' '+(field.getAttribute?.('placeholder')||'')+' '+(field.getAttribute?.('data-placeholder')||'')+' '+(field.getAttribute?.('title')||''));
  const editableFrom=node=>node?.closest?.('textarea,input,[contenteditable="true"],[contenteditable="plaintext-only"]')||null;
  const hasChinese=text=>directionFor(text)==='zh-en';
  const warnChinese=(field,message)=>{
    document.querySelector('.mactranslate-chinese-blocked')?.remove();
    const rect=field?.isConnected?field.getBoundingClientRect?.():null;
    const note=document.createElement('div');
    note.className='mactranslate-chinese-blocked';
    note.textContent=message||'内容含中文，禁止发送';
    note.style.cssText='position:fixed;z-index:2147483647;padding:4px 10px;border-radius:6px;background:#ff3b30;color:#fff;font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;pointer-events:none;';
    note.style.left=Math.max(8,rect?.left||8)+'px';
    note.style.top=Math.max(8,(rect?.top||40)-30)+'px';
    (document.body||document.documentElement).appendChild(note);
    setTimeout(()=>note.remove(),3000);
  };
  if(!window.__MACTRANSLATE_CHINESE_GUARD_R32__){
    window.__MACTRANSLATE_CHINESE_GUARD_R32__=true;
    document.addEventListener('keydown',event=>{
      if(event.key!=='Enter'||event.shiftKey||event.isComposing||event.keyCode===229)return;
      // A real Enter outside IME composition: no composition is in progress.
      window.__MACTRANSLATE_COMPOSING_R14__=false;
      const field=editableFrom(event.target);
      if(!field||isSearchField(field)||!hasChinese(read(field)))return;
      // The main composer's plain Enter goes to translate-then-send. During our
      // own send, Chinese still in the box means the English did not replace
      // it, so that Enter is blocked as well.
      if(field===composer()&&!event.altKey&&!event.ctrlKey&&!event.metaKey&&!window.__MACTRANSLATE_SEND_BYPASS_R14__)return;
      event.preventDefault();
      event.stopImmediatePropagation();
      warnChinese(field);
    },true);
    document.addEventListener('click',event=>{
      const button=event.target.closest?.('button,[role="button"],span[data-icon]');
      if(!button)return;
      const name=((button.getAttribute('aria-label')||'')+' '+(button.getAttribute('data-icon')||'')+' '+(button.getAttribute('data-tid')||'')+' '+(button.getAttribute('data-testid')||'')+' '+(button.getAttribute('title')||'')+' '+String(button.className||'')).toLowerCase();
      if(!/(?:^|[^a-z])send(?:$|[^a-z])|sendbutton|sendmessage|发送|傳送|送出/.test(name))return;
      const main=composer();
      if(main&&hasChinese(read(main))){
        // Only the send button the translate-then-send flow knows may go on
        // (it translates first); any other send control, or our own send
        // whose replacement failed, is blocked.
        const own=sendButton();
        if(!window.__MACTRANSLATE_SEND_BYPASS_R14__&&own&&(event.target===own||own.contains?.(event.target)))return;
        event.preventDefault();
        event.stopImmediatePropagation();
        warnChinese(main);
        return;
      }
      const scope=button.closest('[role="dialog"],[aria-modal="true"]')||document;
      const field=[...scope.querySelectorAll('textarea,input,[contenteditable="true"],[contenteditable="plaintext-only"]')]
        .find(item=>!isSearchField(item)&&!item.closest('.mactranslate-composer-translation')&&item.getClientRects().length&&hasChinese(read(item)));
      if(!field)return;
      event.preventDefault();
      event.stopImmediatePropagation();
      warnChinese(field);
    },true);
  }
  // Files whose names hold Chinese are not attached, also when the page picks
  // them through an input that is not in the document (Telegram), which the
  // page-wide guard cannot see.
  if(!window.__MACTRANSLATE_FILE_GUARD__){
    window.__MACTRANSLATE_FILE_GUARD__=true;
    const watchFiles=input=>{
      if(!(input instanceof HTMLInputElement)||input.type!=='file'||input.__mactranslateFileGuard)return;
      input.__mactranslateFileGuard=true;
      input.addEventListener('change',event=>{
        if(![...(input.files||[])].some(file=>hasChinese(file.name)))return;
        event.preventDefault();
        event.stopImmediatePropagation();
        input.value='';
        warnChinese(input.isConnected?input:composer(),'文件名含中文，禁止发送');
      },true);
    };
    for(const name of ['click','showPicker']){
      const original=HTMLInputElement.prototype[name]||HTMLElement.prototype[name];
      if(typeof original!=='function')continue;
      HTMLInputElement.prototype[name]=function(...args){watchFiles(this);return original.apply(this,args);};
    }
  }
  if(!window.__MACTRANSLATE_COMPOSER_BRIDGE_R14__){
    window.__MACTRANSLATE_COMPOSER_BRIDGE_R14__=true;
    // Tells the page-wide Chinese guard (webview/chinese-send-guard) that this
    // page's marked composer and send button are handled here.
    document.documentElement.dataset.mactranslateBridge='1';
    window.__MACTRANSLATE_PENDING_SEND_R14__=null;
    window.__MACTRANSLATE_SEND_BYPASS_R14__=false;
    window.__MACTRANSLATE_COMPOSING_R14__=false;
    document.addEventListener('compositionstart',event=>{
      const node=composer();
      if(node&&(event.target===node||node.contains?.(event.target)))window.__MACTRANSLATE_COMPOSING_R14__=true;
    },true);
    document.addEventListener('compositionend',()=>{window.__MACTRANSLATE_COMPOSING_R14__=false;},true);
    document.addEventListener('keydown',event=>{
      if(window.__MACTRANSLATE_SEND_BYPASS_R14__)return;
      if(event.key!=='Enter'||event.shiftKey||event.altKey||event.ctrlKey||event.metaKey||event.isComposing||window.__MACTRANSLATE_COMPOSING_R14__)return;
      const node=composer();
      if(!node||!(event.target===node||node.contains?.(event.target)))return;
      const text=read(node);
      const direction=directionFor(text);
      if(direction!=='zh-en')return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if(window.__MACTRANSLATE_ENGINE__==='google'){if(!previewShowing(node,text)){updatePreview(node,'','busy',direction,false);return;}}
      else if(!finalShowing(node,text)){askFinal(node,text,direction);return;}
      window.__MACTRANSLATE_PENDING_SEND_R14__={mode:'keyboard',source:text};
    },true);
    document.addEventListener('click',event=>{
      if(window.__MACTRANSLATE_SEND_BYPASS_R14__)return;
      const button=sendButton();
      if(!button||!(event.target===button||button.contains?.(event.target)))return;
      const node=composer();
      if(!node)return;
      const text=read(node);
      const direction=directionFor(text);
      if(direction!=='zh-en')return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if(window.__MACTRANSLATE_ENGINE__==='google'){if(!previewShowing(node,text)){updatePreview(node,'','busy',direction,false);return;}}
      else if(!finalShowing(node,text)){askFinal(node,text,direction);return;}
      window.__MACTRANSLATE_PENDING_SEND_R14__={mode:'click',source:text};
    },true);
  }
  const node=composer();
  if(!node){clearPreview();return {text:'',direction:'',isComposing:false,translationReady:false,pendingSend:''};}
  if(node.dataset.mactranslateComposer!=='1')node.dataset.mactranslateComposer='1';
  const ownSend=sendButton();
  if(ownSend&&ownSend.dataset.mactranslateSend!=='1')ownSend.dataset.mactranslateSend='1';
  const text=read(node);
  const direction=directionFor(text);
  const isComposing=Boolean(window.__MACTRANSLATE_COMPOSING_R14__);
  if(window.__MACTRANSLATE_FINAL_WANTED__!==text)window.__MACTRANSLATE_FINAL_WANTED__=null;
  if(!text||!direction){
    delete node.dataset.mactranslateTranslatedSource;
    delete node.dataset.mactranslateTranslatedText;
    window.__MACTRANSLATE_PENDING_SEND_R14__=null;
    window.__MACTRANSLATE_FINAL_FOLLOW__=false;
    // A sent or cleared message starts again with no preview.
    const old=document.querySelector('.mactranslate-composer-translation');
    if(old){delete old.dataset.mactranslateFinalSource;delete old.dataset.mactranslateFinalNote;delete old.dataset.mactranslateAppliedSource;}
    clearPreview();
  }else if(direction==='zh-en'&&engine!=='google'&&!window.__MACTRANSLATE_FINAL_FOLLOW__&&window.__MACTRANSLATE_FINAL_WANTED__!==text&&!['mactranslateFinalSource','mactranslateBlockedSource'].some(key=>document.querySelector('.mactranslate-composer-translation')?.dataset[key]===text)){
    // Chinese has no preview while typing: the first Enter shows Gemini's translation.
    clearPreview();
  }else{
    const preview=ensurePreview(node);
    const ready=node.dataset.mactranslateTranslatedSource===text&&Boolean(node.dataset.mactranslateTranslatedText);
    if(preview?.dataset.mactranslateBlockedSource===text){
      const blockedLabel=preview.querySelector('.mactranslate-composer-translation-label');
      if(blockedLabel)blockedLabel.textContent=directionLabel(direction);
    }
    else if(!ready)updatePreview(node,'','busy',direction,false);
    else updatePreview(node,'','ready',direction,false);
    if(preview&&preview.dataset.mactranslateAppliedSource!==text&&ready){
      const value=preview.querySelector('.mactranslate-composer-translation-text');
      if(value)value.textContent=node.dataset.mactranslateTranslatedText||'';
      preview.dataset.mactranslateAppliedText=node.dataset.mactranslateTranslatedText||'';
      preview.dataset.mactranslateAppliedSource=text;
    }
    // Dimmed placeholder while Gemini's translation of this text is on its way.
    const shown=preview?.querySelector('.mactranslate-composer-translation-text');
    if(shown){
      const waiting=engine!=='google'&&direction==='zh-en'&&(window.__MACTRANSLATE_FINAL_WANTED__===text||Boolean(window.__MACTRANSLATE_FINAL_FOLLOW__))&&preview.dataset.mactranslateFinalSource!==text&&preview.dataset.mactranslateBlockedSource!==text;
      const opacity=waiting?'0.45':'';
      if(shown.style.opacity!==opacity)shown.style.opacity=opacity;
      // The earlier translation stays, dimmed, while the edited Chinese is translated.
      if(waiting&&!preview.dataset.mactranslateFinalSource&&shown.textContent!=='Gemini 翻译中…')shown.textContent='Gemini 翻译中…';
    }
  }
  const pending=window.__MACTRANSLATE_PENDING_SEND_R14__;
  if(pending?.source!==text)window.__MACTRANSLATE_PENDING_SEND_R14__=null;
  const preview=document.querySelector('.mactranslate-composer-translation');
  const appliedReady=preview?.dataset.mactranslateAppliedSource===text&&Boolean(preview?.dataset.mactranslateAppliedText);
  const activePending=window.__MACTRANSLATE_PENDING_SEND_R14__;
  return {
    text:text.slice(0,20000),
    direction,
    isComposing,
    translationReady:node.dataset.mactranslateTranslatedSource===text&&Boolean(node.dataset.mactranslateTranslatedText)&&Boolean(appliedReady),
    pendingSend:activePending?.source===text?String(activePending.mode||''):'',
    finalWanted:window.__MACTRANSLATE_FINAL_WANTED__===text,
    finalFollow:engine!=='google'&&direction==='zh-en'&&Boolean(window.__MACTRANSLATE_FINAL_FOLLOW__),
    finalReady:Boolean(appliedReady)&&preview?.dataset.mactranslateFinalSource===text,
    meaningRequest:(()=>{const request=window.__MACTRANSLATE_MEANING_REQUEST__||'';window.__MACTRANSLATE_MEANING_REQUEST__='';return request;})(),
  };
})()
`;

// Chinese in the composer comes with Google's sentence alternatives, like
// translate.google.com; English only gets a reference translation. When the
// alternatives entrance is limited, plain translation is used, no choices.
const translateComposer = async (
  text: string,
  direction: string,
): Promise<ComposerTranslation> => {
  const google =
    direction === 'zh-en' ? await translateWithAlternatives(text) : null;
  if (!google) {
    const response = await translateItems([{ id: 'composer', text }]);
    return response.results[0];
  }
  return {
    id: 'composer',
    originalText: text,
    status: 'ok',
    translatedText: google.sentences.map(item => item.translation).join(''),
    sourceLanguage: 'zh-Hans',
    targetLanguage: 'en',
    engine: 'Google',
    sentences: google.sentences.map(item => ({
      ...item,
      choices: item.alternatives.map(alternative => ({
        text: alternative,
        meaning: sentenceMeanings.get(alternative.trim()) ?? '',
      })),
    })),
  };
};

// Fill each choice's Chinese meaning after the preview is already shown.
const fillChoiceMeanings = async (
  contents: WebContents,
  sourceText: string,
  sentences: ComposerSentence[],
) => {
  const alternatives = [
    ...new Set(
      sentences
        .flatMap(item => item.alternatives)
        .map(text => text.trim())
        .filter(Boolean),
    ),
  ];
  // Choices seen before keep their meaning; the rest go in one request, one
  // per line, to keep Google traffic low.
  const missing = alternatives.filter(text => !sentenceMeanings.has(text));
  if (missing.length > 0) {
    const response = await translateWithGoogle([
      { id: 'meanings', text: missing.join('\n') },
    ]);
    const lines = String(response.results[0]?.translatedText ?? '').split('\n');
    if (lines.length === missing.length) {
      missing.forEach((text, index) => rememberMeaning(text, lines[index]));
    }
  }
  const meaningOf = Object.fromEntries(
    alternatives
      .filter(text => sentenceMeanings.has(text))
      .map(text => [text, sentenceMeanings.get(text)]),
  );
  if (Object.keys(meaningOf).length === 0 || contents.isDestroyed()) return;
  // An open choice list gets the meanings as soon as they arrive.
  await contents.executeJavaScript(
    `(()=>{const preview=document.querySelector('.mactranslate-composer-translation');if(preview?.dataset.mactranslateAppliedSource!==${JSON.stringify(sourceText)})return;const meanings=${JSON.stringify(meaningOf)};for(const span of preview.querySelectorAll('.mactranslate-sentence')){const choices=JSON.parse(span.dataset.choices||'[]');span.dataset.choices=JSON.stringify(choices.map(choice=>({...choice,meaning:meanings[choice.text.trim()]||choice.meaning})));}window.__MACTRANSLATE_REFRESH_CHOICES__?.();})()`,
    true,
  );
};

// Chinese meaning of each English sentence in the composer preview, for the
// hover check. One request for all sentences, one per line; one request per
// sentence when the lines do not come back one-to-one.
const fillSentenceMeanings = async (
  contents: WebContents,
  sentences: string[],
) => {
  const texts = [
    ...new Set(sentences.map(text => text.trim()).filter(Boolean)),
  ];
  const wanted = texts.filter(
    text => !sentenceMeanings.has(text) && !meaningsInFlight.has(text),
  );
  if (wanted.length > 0) {
    for (const text of wanted) meaningsInFlight.add(text);
    try {
      const joined = await translateItems([
        { id: 'meanings', text: wanted.join('\n') },
      ]);
      let lines =
        joined.results[0]?.status === 'ok'
          ? String(joined.results[0].translatedText ?? '').split('\n')
          : [];
      if (lines.length !== wanted.length) {
        const each = await translateItems(
          wanted.map((text, index) => ({ id: String(index), text })),
        );
        const byId = new Map(
          each.results.map(result => [String(result.id), result]),
        );
        lines = wanted.map((_, index) => {
          const result = byId.get(String(index));
          return result?.status === 'ok'
            ? String(result.translatedText ?? '')
            : '';
        });
      }
      wanted.forEach((text, index) =>
        rememberMeaning(text, lines[index] ?? ''),
      );
    } finally {
      for (const text of wanted) meaningsInFlight.delete(text);
    }
  }
  const meanings = Object.fromEntries(
    texts
      .filter(text => sentenceMeanings.has(text))
      .map(text => [text, sentenceMeanings.get(text)]),
  );
  if (Object.keys(meanings).length === 0 || contents.isDestroyed()) return;
  await contents.executeJavaScript(
    `(()=>{const meanings=${JSON.stringify(meanings)};for(const span of document.querySelectorAll('.mactranslate-composer-translation .mactranslate-sentence')){const text=span.textContent.trim();if(meanings[text]){span.dataset.meaning=meanings[text];span.dataset.meaningFor=text;}}window.__MACTRANSLATE_REFRESH_MEANING__?.();})()`,
    true,
  );
};

// Finds and reads the main composer; shared by the apply and check scripts.
const composerFinderScript = (service: string) => String.raw`
  const clean=value=>String(value??'').replace(/[\u200B\u200C\u200D\u2060\uFEFF]/g,'').replace(/\u00a0/g,' ').replace(/\r\n?/g,'\n').trim();
  const isComposer=node=>Boolean(node&&node.matches?.('textarea,input,[contenteditable="true"],[contenteditable="plaintext-only"]'));
  const composer=()=>{
    const selectors=service==='telegram'
      ? ['#editable-message-text']
      : service==='signal'
        ? ['.module-composition-input .ql-editor[contenteditable="true"]','.module-composition-input [contenteditable="true"]']
        : service==='whatsapp'
          ? ['footer [contenteditable="true"][role="textbox"]','footer [contenteditable="true"]','[data-testid="conversation-compose-box-input"] [contenteditable="true"]']
          : ['[data-tid="ckeditor"] [contenteditable="true"]','[data-tid="message-compose-box"] [contenteditable="true"]','[data-tid="compose-box"] [contenteditable="true"]','form [contenteditable="true"][role="textbox"]'];
    for(const selector of selectors){const node=document.querySelector(selector);if(isComposer(node))return node;}
    const candidates=[...document.querySelectorAll('textarea,input,[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"]')]
      .filter(node=>isComposer(node)&&!node.closest?.('.mactranslate-composer-translation'))
      .filter(node=>{const r=node.getBoundingClientRect?.();const st=getComputedStyle(node);return r&&r.width>80&&r.height>16&&r.bottom>innerHeight*.45&&st.visibility!=='hidden'&&st.display!=='none';});
    candidates.sort((a,b)=>{
      const score=node=>{const r=node.getBoundingClientRect();const role=node.getAttribute?.('role')||'';const aria=(node.getAttribute?.('aria-label')||'').toLowerCase();const ph=(node.getAttribute?.('data-placeholder')||node.getAttribute?.('placeholder')||'').toLowerCase();let x=r.bottom/Math.max(1,innerHeight)*100; if(role==='textbox')x+=40; if(aria.includes('message')||aria.includes('chat')||aria.includes('type'))x+=35; if(ph.includes('message')||ph.includes('chat')||ph.includes('type'))x+=35; if(node.closest?.('footer,form,[class*=composition],[class*=compose],[data-tid*=compose],[data-testid*=compose]'))x+=45; return x;};
      return score(b)-score(a);
    });
    return candidates[0]||null;
  };
  const read=node=>clean('value' in node?node.value:(node.innerText||node.textContent));
`;

const composerApplyScript = (
  service: string,
  sourceText: string,
  translated: ComposerTranslation,
) => String.raw`
(() => {
  const service=${JSON.stringify(service)};
  const sourceText=${JSON.stringify(sourceText)};
  const translated=${JSON.stringify(translated)};
${composerFinderScript(service)}
  const sendButton=()=>{
    // Telegram's main button sends, saves an edit or sends with a forward.
    if(service==='telegram'){
      const main=composer()?.closest?.('.Composer')?.querySelector?.('button.main-button')||document.querySelector('button[data-testid="composer-main-button"]');
      if(main)return main;
    }
    const selectors=service==='telegram'
      ? ['button.Button.send','button[aria-label="Send"]','button[aria-label*="Send" i]','button[aria-label*="发送"]','.send-button']
      : service==='signal'
        ? ['.module-composition-area__send-button','button[aria-label*="Send" i]','button[aria-label*="发送"]']
        : service==='whatsapp'
          ? ['button[aria-label="Send"]','button[aria-label*="Send" i]','button[aria-label="发送"]','button[aria-label*="发送"]','span[data-icon="send"]','span[data-icon="wds-ic-send-filled"]','span[data-icon*="send"]']
          : ['button[data-tid="send-button"]','button[data-tid*="send" i]','button[aria-label*="Send" i]','button[aria-label*="发送"]'];
    for(const selector of selectors){const node=document.querySelector(selector);if(node)return node.matches?.('button')?node:(node.closest?.('button')||node);}
    return null;
  };
  const preview=document.querySelector('.mactranslate-composer-translation');
  const node=composer();
  if(!node||read(node)!==sourceText)return {applied:false};
  const value=preview?.querySelector('.mactranslate-composer-translation-text');
  const label=preview?.querySelector('.mactranslate-composer-translation-label');
  const chineseSource=/[\u2E80-\u2FDF\u3000-\u303F\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u.test(sourceText);
  const direction=chineseSource?'中文 → English':'English → 中文';
  // Once the final translation is shown, a later Google result for the same
  // text (preview poll, failure, block) leaves it as it is.
  const keepFinal=!translated.final&&preview?.dataset.mactranslateFinalSource===sourceText&&preview?.dataset.mactranslateAppliedSource===sourceText&&Boolean(preview?.dataset.mactranslateAppliedText);
  const failed=!keepFinal&&(translated.status!=='ok'||!translated.translatedText);
  if(translated.final){
    window.__MACTRANSLATE_FINAL_WANTED__=null;
    if(value)value.style.opacity='';
  }
  // English is sent as typed; only Chinese has to come out as clean English.
  const blocked=!chineseSource||keepFinal?'':failed
    ? (translated.message||'翻译失败')
    : /[\u2E80-\u2FDF\u3000-\u303F\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u.test(translated.translatedText) ? '译文仍含中文' : '';
  if(failed&&!chineseSource){
    if(label)label.textContent=direction;
    if(value)value.textContent='参考译文失败：'+(translated.message||'翻译失败');
    window.__MACTRANSLATE_PENDING_SEND_R14__=null;
    return {applied:true};
  }
  if(blocked){
    if(label)label.textContent=direction;
    if(value)value.textContent='无法发送：'+blocked;
    if(preview){preview.style.borderLeftColor='#ff9f0a';preview.dataset.mactranslateBlockedSource=sourceText;}
    // Only English may be sent: Chinese that cannot be fully translated is blocked.
    window.__MACTRANSLATE_PENDING_SEND_R14__=null;
    return {applied:true};
  }
  node.dataset.mactranslateTranslatedSource=sourceText;
  node.dataset.mactranslateTranslatedText=keepFinal?preview.dataset.mactranslateAppliedText:translated.translatedText;
  // English: Google's reference preview while typing. Chinese: the final
  // translation is rendered once (a picked choice is kept and sent).
  const render=Boolean(preview)&&!keepFinal&&(preview.dataset.mactranslateAppliedSource!==sourceText||(Boolean(translated.final)&&preview.dataset.mactranslateFinalSource!==sourceText));
  if(preview){
    preview.style.borderLeftColor='#0a84ff';
    delete preview.dataset.mactranslateBlockedSource;
    if(render){
      preview.dataset.mactranslateEngine=translated.engine||'Google';
      if(translated.final){
        preview.dataset.mactranslateFinalSource=sourceText;
        preview.dataset.mactranslateFinalNote=translated.finalNote||'';
      }else{
        delete preview.dataset.mactranslateFinalSource;
        delete preview.dataset.mactranslateFinalNote;
      }
    }
  }
  const finalNote=preview?.dataset.mactranslateFinalSource===sourceText?preview.dataset.mactranslateFinalNote||'':'';
  if(label)label.textContent=finalNote?direction+' · '+finalNote:direction;
  if(preview){
    if(render){
      if(value){
        value.textContent='';
        // Without Google's sentences (e.g. Apple's translation) the English is
        // split at sentence ends, so each sentence can still be hovered.
        const sentences=Array.isArray(translated.sentences)&&translated.sentences.length
          ? translated.sentences.map(sentence=>({text:sentence.translation,choices:sentence.choices||[]}))
          : chineseSource
            ? (translated.translatedText.match(/[^.!?\n]*[.!?]+["'\u2019\u201d)\]]*\s*|[^.!?\n]+\s*|\n+/g)||[]).map(text=>({text,choices:[]}))
            : [];
        if(sentences.length){
          for(const sentence of sentences){
            if(!sentence.text.trim()){value.appendChild(document.createTextNode(sentence.text));continue;}
            const span=document.createElement('span');
            span.className='mactranslate-sentence';
            span.dataset.choices=JSON.stringify(sentence.choices);
            span.textContent=sentence.text;
            // Each sentence is visibly separate so it is clear which one a click changes.
            span.style.cssText='border-bottom:1px dashed rgba(10,132,255,.6);border-radius:3px;padding:0 2px;margin-right:3px;cursor:'+(sentence.choices.length?'pointer':'default')+';';
            span.addEventListener('mouseenter',()=>{span.style.background='rgba(10,132,255,.16)';});
            span.addEventListener('mouseleave',()=>{span.style.background='';});
            value.appendChild(span);
          }
        }else value.textContent=translated.translatedText;
      }
      preview.dataset.mactranslateAppliedText=translated.translatedText;
      preview.dataset.mactranslateAppliedSource=sourceText;
    }
  }
  const pendingState=window.__MACTRANSLATE_PENDING_SEND_R14__;
  const pending=pendingState?.source===sourceText?String(pendingState.mode||''):'';
  if(!pending)return {applied:true};
  const outgoing=preview?.dataset.mactranslateAppliedSource===sourceText&&preview?.dataset.mactranslateAppliedText
    ? preview.dataset.mactranslateAppliedText
    : translated.translatedText;
  if(/[\u2E80-\u2FDF\u3000-\u303F\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u.test(outgoing)){
    if(value)value.textContent='无法发送：译文仍含中文';
    if(preview){preview.style.borderLeftColor='#ff9f0a';preview.dataset.mactranslateBlockedSource=sourceText;}
    window.__MACTRANSLATE_PENDING_SEND_R14__=null;
    return {applied:true};
  }
  const replaceText=text=>{
    node.focus();
    if(node instanceof HTMLInputElement||node instanceof HTMLTextAreaElement){
      const proto=node instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
      const setter=Object.getOwnPropertyDescriptor(proto,'value')?.set;
      if(setter)setter.call(node,text);else node.value=text;
      node.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:text}));
      return;
    }
    const selection=getSelection();
    const range=document.createRange();
    range.selectNodeContents(node);
    selection?.removeAllRanges();
    selection?.addRange(range);
    let inserted=false;
    try{inserted=Boolean(document.execCommand?.('insertText',false,text));}catch{}
    if(!inserted){
      node.textContent=text;
      node.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:text}));
    }
    const end=document.createRange();
    end.selectNodeContents(node);
    end.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(end);
  };
  // Telegram's native composer already accepts the existing execCommand path,
  // so keep that proven behavior unchanged. WhatsApp (Lexical), Teams (CKEditor)
  // and Signal (Quill) keep their own editor model outside the DOM; direct DOM
  // replacement can look correct while Enter still sends the old source text.
  // For those editors, select the source here and let Electron insert the
  // translation as a real native text-input operation in the main process.
  if(service==='telegram'){
    replaceText(outgoing);
  }else{
    node.focus();
    if(node instanceof HTMLInputElement||node instanceof HTMLTextAreaElement){
      node.select();
    }else{
      const selection=getSelection();
      const range=document.createRange();
      range.selectNodeContents(node);
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }
  window.__MACTRANSLATE_PENDING_SEND_R14__=null;
  window.__MACTRANSLATE_SEND_BYPASS_R14__=true;
  setTimeout(()=>{window.__MACTRANSLATE_SEND_BYPASS_R14__=false;},900);
  const nativeOutgoing=service==='telegram'?undefined:outgoing;
  if(pending==='click'){
    const button=sendButton();
    const rect=button?.getBoundingClientRect?.();
    if(rect&&rect.width>0&&rect.height>0)return {applied:true,send:'click',outgoing:nativeOutgoing,expected:outgoing,x:rect.left+rect.width/2,y:rect.top+rect.height/2};
  }
  return {applied:true,send:'keyboard',outgoing:nativeOutgoing,expected:outgoing};
})()
`;

// Before pressing Enter: the composer must hold no Chinese.
const composerCheckScript = (service: string) => String.raw`
(() => {
  const service=${JSON.stringify(service)};
${composerFinderScript(service)}
  const node=composer();
  const text=node?read(node):'';
  return {ok:Boolean(text)&&!/[\u2E80-\u2FDF\u3000-\u303F\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u.test(text)};
})()
`;

// Select the composer's whole text again, for a second native insert.
const composerSelectScript = (service: string) => String.raw`
(() => {
  const service=${JSON.stringify(service)};
${composerFinderScript(service)}
  const node=composer();
  if(!node)return false;
  node.focus();
  if(node instanceof HTMLInputElement||node instanceof HTMLTextAreaElement){node.select();return true;}
  const selection=getSelection();
  const range=document.createRange();
  range.selectNodeContents(node);
  selection?.removeAllRanges();
  selection?.addRange(range);
  return true;
})()
`;

const composerSendFailedScript = (service: string) => String.raw`
(() => {
  const service=${JSON.stringify(service)};
${composerFinderScript(service)}
  window.__MACTRANSLATE_SEND_BYPASS_R14__=false;
  window.__MACTRANSLATE_PENDING_SEND_R14__=null;
  const node=composer();
  const rect=node?.getBoundingClientRect?.();
  document.querySelector('.mactranslate-chinese-blocked')?.remove();
  const note=document.createElement('div');
  note.className='mactranslate-chinese-blocked';
  note.textContent='英文没能替换掉中文，未发送';
  note.style.cssText='position:fixed;z-index:2147483647;padding:4px 10px;border-radius:6px;background:#ff3b30;color:#fff;font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;pointer-events:none;';
  note.style.left=Math.max(8,rect?.left||8)+'px';
  note.style.top=Math.max(8,(rect?.top||40)-30)+'px';
  (document.body||document.documentElement).appendChild(note);
  setTimeout(()=>note.remove(),4000);
  return true;
})()
`;

const scheduleComposer = (
  service: string,
  contents: WebContents,
  delay = COMPOSER_KICK_DELAY_MS,
) => {
  const target = liveTargets.get(contents.id);
  if (!target || contents.isDestroyed()) return;
  if (target.composerKickTimer) clearTimeout(target.composerKickTimer);
  target.composerKickTimer = setTimeout(() => {
    const current = liveTargets.get(contents.id);
    if (current) current.composerKickTimer = null;
    void processComposer(service, contents);
  }, delay);
};

// Choice meanings and the hover meaning of each English sentence, filled in
// after the preview is shown.
const fillComposerMeanings = (
  contents: WebContents,
  text: string,
  direction: string,
  result: ComposerTranslation,
) => {
  if (result.sentences?.length && googleAvailable()) {
    void fillChoiceMeanings(contents, text, result.sentences).catch(() => {});
  }
  if (direction === 'zh-en' && result.status === 'ok') {
    void contents
      .executeJavaScript(
        `[...document.querySelectorAll('.mactranslate-composer-translation .mactranslate-sentence')].map(span=>span.textContent)`,
        true,
      )
      .then(sentences =>
        fillSentenceMeanings(contents, Array.isArray(sentences) ? sentences : []),
      )
      .catch(() => {});
  }
};

const HAN_TEXT = /[\u2E80-\u2FDF\u3000-\u303F\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u;

// First Enter on Chinese: Gemini's translation is shown in the preview.
// When Gemini fails or takes longer than 15 s, Google's translation is shown
// instead, labelled 改用谷歌翻译. Runs beside the composer loop.
const finishFinal = async (
  service: string,
  contents: WebContents,
  text: string,
) => {
  try {
    const gemini = await translateWithGemini(text);
    const result: ComposerTranslation =
      gemini.ok && gemini.text && !HAN_TEXT.test(gemini.text)
        ? {
            id: 'composer',
            originalText: text,
            status: 'ok',
            translatedText: gemini.text,
            sourceLanguage: 'zh-Hans',
            targetLanguage: 'en',
            engine: 'Gemini',
            final: true,
          }
        : {
            ...(await translateComposer(text, 'zh-en')),
            final: true,
            finalNote: '改用谷歌翻译',
          };
    if (!liveTargets.has(contents.id) || contents.isDestroyed()) return;
    const applied: ComposerApplyResult | null =
      await contents.executeJavaScript(
        composerApplyScript(service, text, result),
        true,
      );
    // A translation of text that was edited meanwhile is dropped.
    if (!applied?.applied) return;
    const target = liveTargets.get(contents.id);
    if (target && result.status === 'ok') target.finalResult = { text, result };
    fillComposerMeanings(contents, text, 'zh-en', result);
  } catch {
    // The page may navigate mid-flight; the next Enter asks again.
  } finally {
    const target = liveTargets.get(contents.id);
    if (target?.finalInFlight === text) target.finalInFlight = '';
  }
};

const processComposer = async (service: string, contents: WebContents) => {
  const target = liveTargets.get(contents.id);
  if (!target || contents.isDestroyed()) return;
  if (target.composerBusy) {
    target.composerQueued = true;
    return;
  }
  target.composerBusy = true;
  try {
    const engine = getComposerEngine();
    const state: ComposerState | null = await contents.executeJavaScript(
      composerBridgeScript(service, engine),
      true,
    );
    if (state?.meaningRequest) {
      void fillSentenceMeanings(contents, [state.meaningRequest]).catch(
        () => {},
      );
    }
    const text = String(state?.text ?? '').trim();
    if (!text || !state?.direction) return;
    if (text !== target.composerText) {
      if (!target.composerText) warmGoogleConnection();
      if (state.direction === 'zh-en' && engine === 'gemini') {
        warmGeminiConnection();
      }
      target.composerText = text;
      target.composerTextAt = Date.now();
    }
    const gemini = engine === 'gemini' && state.direction === 'zh-en';
    if (gemini && !state.finalReady && target.finalInFlight !== text) {
      // Enter asks at once; an edit after the first Enter asks by itself once
      // typing pauses, one request per text.
      const followEdit =
        state.finalFollow &&
        !state.isComposing &&
        target.finalTried !== text &&
        Date.now() - target.composerTextAt >= FINAL_FOLLOW_SETTLE_MS;
      if (state.finalWanted || followEdit) {
        target.finalInFlight = text;
        target.finalTried = text;
        void finishFinal(service, contents, text);
      }
    }
    // With Gemini, Chinese gets no Google preview while typing.
    if (gemini && !state.pendingSend) return;
    if (
      !state.pendingSend &&
      Date.now() - target.composerTextAt < COMPOSER_SETTLE_MS
    ) {
      return;
    }
    // Signal's IME composition must finish before we touch its composer.
    if (service === 'signal' && state.isComposing) return;
    if (state.translationReady && !state.pendingSend) return;

    // Sending a shown final translation needs no new request.
    const shownFinal =
      state.pendingSend &&
      state.finalReady &&
      target.finalResult?.text === text
        ? target.finalResult.result
        : null;
    const result = shownFinal ?? (await translateComposer(text, state.direction));
    if (!result || contents.isDestroyed()) return;

    const applied: ComposerApplyResult | null =
      await contents.executeJavaScript(
        composerApplyScript(service, text, result),
        true,
      );
    fillComposerMeanings(contents, text, state.direction, result);
    if (!applied?.send || contents.isDestroyed()) return;

    if (typeof applied.outgoing === 'string' && applied.outgoing.trim()) {
      await new Promise(resolve => setTimeout(resolve, 8));
      contents.insertText(applied.outgoing);
      await new Promise(resolve => setTimeout(resolve, 32));
    } else {
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    // No Chinese may be sent: the composer must hold only the translation
    // before Enter/Send. One more select-and-insert, then give up unsent.
    const composerClean = async () =>
      Boolean(
        (await contents.executeJavaScript(composerCheckScript(service), true))
          ?.ok,
      );
    if (!(await composerClean())) {
      const retryText = applied.expected ?? applied.outgoing ?? '';
      if (
        retryText.trim() &&
        !contents.isDestroyed() &&
        (await contents.executeJavaScript(composerSelectScript(service), true))
      ) {
        await new Promise(resolve => setTimeout(resolve, 8));
        contents.insertText(retryText);
        await new Promise(resolve => setTimeout(resolve, 32));
      }
      if (contents.isDestroyed()) return;
      if (!(await composerClean())) {
        await contents.executeJavaScript(
          composerSendFailedScript(service),
          true,
        );
        return;
      }
    }
    if (contents.isDestroyed()) return;

    if (
      applied.send === 'click' &&
      typeof applied.x === 'number' &&
      Number.isFinite(applied.x) &&
      typeof applied.y === 'number' &&
      Number.isFinite(applied.y)
    ) {
      const x = Math.max(0, Math.round(applied.x ?? 0));
      const y = Math.max(0, Math.round(applied.y ?? 0));
      contents.sendInputEvent({ type: 'mouseMove', x, y });
      contents.sendInputEvent({
        type: 'mouseDown',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
      contents.sendInputEvent({
        type: 'mouseUp',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
    } else {
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'ENTER' });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'ENTER' });
    }
  } catch {
    // The page may navigate or reload mid-flight; the next poll retries.
  } finally {
    const current = liveTargets.get(contents.id);
    if (current) {
      current.composerBusy = false;
      if (current.composerQueued) {
        current.composerQueued = false;
        scheduleComposer(service, contents, 0);
      }
    }
  }
};

// --- Voice messages (WhatsApp, Signal, Telegram): on-device speech-to-text, then translation ---

const VOICE_SERVICES = new Set(['whatsapp', 'signal', 'telegram']);
// Signal's renderer state (reduxStore, attachment URLs) lives in its preload
// world, which Electron runs as isolated world 999.
const SIGNAL_PRELOAD_WORLD = 999;

const runVoiceScript = (
  service: string,
  contents: WebContents,
  code: string,
) =>
  service === 'signal'
    ? contents.executeJavaScriptInIsolatedWorld(
        SIGNAL_PRELOAD_WORLD,
        [{ code }],
        true,
      )
    : contents.executeJavaScript(code, true);

const VOICE_PAGE_HELPERS = String.raw`
  const visibleRow=row=>{const r=row.getBoundingClientRect();return r.width>0&&r.height>0&&r.bottom>=0&&r.top<=innerHeight;};
  const signalVoice=attachment=>attachment&&attachment.path&&String(attachment.contentType||'').startsWith('audio/')&&((attachment.flags&1)===1||!attachment.fileName);
  // Decode with the page's own decoder and return 16 kHz mono WAV as base64.
  const toWavBase64=async buffer=>{
    const audio=await new OfflineAudioContext(1,1,16000).decodeAudioData(buffer);
    if(audio.duration>300)throw new Error('语音超过 5 分钟，未转文字');
    const length=audio.length;
    const pcm=new Int16Array(length);
    for(let i=0;i<length;i++){
      let sample=0;
      for(let c=0;c<audio.numberOfChannels;c++)sample+=audio.getChannelData(c)[i];
      sample/=audio.numberOfChannels;
      pcm[i]=Math.max(-1,Math.min(1,sample))*32767;
    }
    const bytes=new Uint8Array(44+pcm.byteLength);
    const view=new DataView(bytes.buffer);
    const tag=(offset,text)=>{for(let i=0;i<text.length;i++)view.setUint8(offset+i,text.charCodeAt(i));};
    tag(0,'RIFF');view.setUint32(4,36+pcm.byteLength,true);tag(8,'WAVE');tag(12,'fmt ');
    view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
    view.setUint32(24,audio.sampleRate,true);view.setUint32(28,audio.sampleRate*2,true);
    view.setUint16(32,2,true);view.setUint16(34,16,true);tag(36,'data');view.setUint32(40,pcm.byteLength,true);
    bytes.set(new Uint8Array(pcm.buffer),44);
    let binary='';
    for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode.apply(null,bytes.subarray(i,i+32768));
    return btoa(binary);
  };
`;

// Visible incoming voice messages that have no transcript yet.
const voiceScanScript = (service: string) => String.raw`
(() => {
  ${VOICE_PAGE_HELPERS}
  if(document.visibilityState==='hidden')return [];
  const ids=[];
  if(${JSON.stringify(service)}==='signal'){
    const lookup=globalThis.reduxStore?.getState?.()?.conversations?.messagesLookup||{};
    for(const row of [...document.querySelectorAll('[data-message-id][role="listitem"]')].slice(-60)){
      if(!visibleRow(row)||row.querySelector('.mactranslate-voice'))continue;
      const id=row.getAttribute('data-message-id');
      const msg=lookup[id];
      if(msg?.type==='incoming'&&(msg.attachments||[]).some(signalVoice)&&!ids.includes(id))ids.push(id);
    }
    return ids;
  }
  if(${JSON.stringify(service)}==='telegram'){
    const chatId=String(location.hash.replace(/^#/,'').split('?')[0].split('_')[0]||'');
    if(!/^-?[0-9]+$/.test(chatId))return [];
    for(const row of [...document.querySelectorAll('.Message.message-list-item[data-message-id]')].slice(-60)){
      if(!visibleRow(row)||row.classList.contains('own')||row.querySelector('.mactranslate-voice'))continue;
      if(!row.querySelector('.message-content.voice'))continue;
      const id=chatId+'|'+row.getAttribute('data-message-id');
      if(!ids.includes(id))ids.push(id);
    }
    return ids;
  }
  let Msg=null;
  try{Msg=window.require?.('WAWebCollections')?.Msg;}catch{}
  if(!Msg)return [];
  for(const row of [...document.querySelectorAll('[data-id]')].slice(-60)){
    if(!visibleRow(row)||row.querySelector('.mactranslate-voice'))continue;
    const id=row.getAttribute('data-id');
    let msg=null;
    try{msg=Msg.get(id);}catch{}
    if(!msg||(msg.type!=='ptt'&&msg.type!=='audio')||msg.id?.fromMe)continue;
    if(!ids.includes(id))ids.push(id);
  }
  return ids;
})()
`;

// WhatsApp: download like whatsapp-web.js resolveMediaBlob. Signal: fetch the
// attachment:// URL Signal itself builds (getLocalAttachmentUrl).
const voiceAudioScript = (service: string, id: string) => String.raw`
(async () => {
  ${VOICE_PAGE_HELPERS}
  try{
    const id=${JSON.stringify(id)};
    if(${JSON.stringify(service)}==='signal'){
      const msg=globalThis.reduxStore?.getState?.()?.conversations?.messagesLookup?.[id];
      const attachment=(msg?.attachments||[]).find(signalVoice);
      if(!attachment)return {ok:false,message:'语音还没下载'};
      const url=new URL('attachment://v'+(attachment.version===2?2:1)+'/'+String(attachment.path).split('\\').join('/'));
      if(attachment.version===2&&attachment.localKey)url.searchParams.set('key',attachment.localKey);
      if(globalThis.userId)url.searchParams.set('userId',globalThis.userId);
      if(attachment.size!=null)url.searchParams.set('size',String(attachment.size));
      if(attachment.contentType)url.searchParams.set('contentType',attachment.contentType);
      const response=await fetch(url.toString());
      if(!response.ok)return {ok:false,message:'读取语音失败'};
      return {ok:true,wav:await toWavBase64(await response.arrayBuffer())};
    }
    if(${JSON.stringify(service)}==='telegram'){
      const [chatId,messageId]=id.split('|');
      const slot=Number(new URL(location.href).searchParams.get('account'))||1;
      const channel=new BroadcastChannel('tt-global_'+slot);
      const token=Math.floor(Math.random()*1000000000)+1000000;
      const pending=new Map();
      channel.addEventListener('message',event=>{
        const data=event?.data;
        if(data?.type!=='messageResponse'||data.token!==token)return;
        const resolve=pending.get(data.messageId);
        if(resolve){pending.delete(data.messageId);resolve(data.response);}
      });
      const callApi=(name,args,timeoutMs=30000)=>new Promise((resolve,reject)=>{
        const requestId='mactr-voice-'+Date.now()+'-'+Math.random().toString(36).slice(2);
        const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error('Telegram 接口超时'));},timeoutMs);
        pending.set(requestId,response=>{clearTimeout(timer);resolve(response);});
        channel.postMessage({type:'callApi',token,messageId:requestId,name,args});
      });
      try{
        let chat={id:chatId};
        // Channels and supergroups need the chat (with its access hash) from the chat list.
        if(BigInt(chatId)<-1000000000000n){
          const cache=window.__MACTRANSLATE_TG_CHATS__||(window.__MACTRANSLATE_TG_CHATS__=new Map());
          for(const archived of [false,true]){
            let args={limit:100,archived,withPinned:!archived};
            for(let page=0;page<(archived?2:5)&&!cache.has(chatId);page++){
              const result=await callApi('fetchChats',[args]);
              for(const item of result?.chats||[])if(item?.id)cache.set(String(item.id),item);
              const nextId=Number(result?.nextOffsetId||0);const nextPeer=String(result?.nextOffsetPeerId||'');const nextDate=Number(result?.nextOffsetDate||0);
              if(!nextId||!nextPeer||!nextDate)break;
              args={limit:100,archived,withPinned:false,offsetDate:nextDate,offsetPeer:cache.get(nextPeer)||{id:nextPeer},offsetId:nextId};
            }
          }
          if(!cache.has(chatId))return {ok:false,message:'找不到这个群组，语音未转文字'};
          chat=cache.get(chatId);
        }
        const found=await callApi('fetchMessage',[{chat,messageId:Number(messageId)}]);
        const voice=found?.message?.content?.voice;
        if(!voice?.id)return {ok:false,message:'读取语音失败'};
        const media=await callApi('downloadMedia',[{url:'document'+voice.id,mediaFormat:0}],60000);
        const blob=media?.dataBlob;
        if(!(blob instanceof Blob))return {ok:false,message:'语音下载失败'};
        return {ok:true,wav:await toWavBase64(await blob.arrayBuffer())};
      }finally{channel.close();}
    }
    const {Msg}=window.require('WAWebCollections');
    const msg=Msg.get(id)||(await Msg.getMessagesById([id]))?.messages?.[0];
    if(!msg||!msg.mediaData||msg.mediaData.mediaStage==='REUPLOADING')return {ok:false,message:'语音还不能下载'};
    await msg.downloadMedia({downloadEvenIfExpensive:true,rmrReason:1,isUserInitiated:true});
    const stage=String(msg.mediaData.mediaStage||'');
    if(stage.includes('ERROR')||stage==='FETCHING')return {ok:false,message:'语音下载失败'};
    const cached=window.require('WAWebMediaInMemoryBlobCache').InMemoryMediaBlobCache.get(msg.mediaObject?.filehash);
    const blob=cached||msg.mediaObject?.mediaBlob?.forceToBlob?.();
    if(!blob)return {ok:false,message:'读取语音失败'};
    return {ok:true,wav:await toWavBase64(await blob.arrayBuffer())};
  }catch(error){return {ok:false,message:String(error?.message||error).startsWith('语音')?String(error.message):'读取语音失败：'+(error?.message||error)};}
})()
`;

const voiceApplyScript = (
  service: string,
  id: string,
  label: string,
  transcript: string,
  translation: string,
) => String.raw`
(() => {
  const id=${JSON.stringify(id)};
  const escape=value=>globalThis.CSS?.escape?CSS.escape(value):String(value).replace(/["]/g,'');
  const signal=${JSON.stringify(service)}==='signal';
  const telegram=${JSON.stringify(service)}==='telegram';
  const row=telegram
    ? document.querySelector('.Message.message-list-item[data-message-id="'+escape(id.split('|')[1])+'"]')
    : document.querySelector(signal?'[data-message-id="'+escape(id)+'"][role="listitem"]':'[data-id="'+escape(id)+'"]');
  if(!row)return false;
  let box=row.querySelector('.mactranslate-voice');
  if(!box){
    box=document.createElement('div');
    box.className='mactranslate-voice';
    box.style.cssText='display:block;box-sizing:border-box;margin:4px 6px 2px;padding:4px 8px;border-left:2px solid #0a84ff;border-radius:3px;background:rgba(10,132,255,.08);color:inherit;font:12px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:pre-wrap;overflow-wrap:anywhere;max-width:520px;user-select:text;';
    const container=telegram
      ? row.querySelector('.message-content.voice')||row
      : signal
        ? row.querySelector('.module-message__container')||row.querySelector('.module-message')||row
        : row.querySelector('.message-in,.message-out')||row;
    container.appendChild(box);
  }
  box.textContent='';
  const head=document.createElement('div');
  head.textContent=${JSON.stringify(label)};
  head.style.cssText='opacity:.58;font-size:10px;line-height:1.25;margin-bottom:2px;';
  const original=document.createElement('div');
  original.textContent=${JSON.stringify(transcript)};
  original.style.cssText='opacity:.75;';
  box.append(head,original);
  if(${JSON.stringify(translation)}){
    const translated=document.createElement('div');
    translated.textContent=${JSON.stringify(translation)};
    translated.style.cssText='margin-top:2px;';
    box.appendChild(translated);
  }
  return true;
})()
`;

const processVoices = async (service: string, contents: WebContents) => {
  const target = liveTargets.get(contents.id);
  if (
    !VOICE_SERVICES.has(service) ||
    !target ||
    target.voiceBusy ||
    contents.isDestroyed()
  )
    return;
  target.voiceBusy = true;
  const show = (
    id: string,
    label: string,
    transcript: string,
    translation: string,
  ) =>
    runVoiceScript(
      service,
      contents,
      voiceApplyScript(service, id, label, transcript, translation),
    );
  try {
    const ids: string[] = await runVoiceScript(
      service,
      contents,
      voiceScanScript(service),
    );
    const id = (Array.isArray(ids) ? ids : []).find(
      item => !target.voiceDone.has(item),
    );
    if (!id) return;
    target.voiceDone.add(id);
    const audio = await runVoiceScript(
      service,
      contents,
      voiceAudioScript(service, id),
    );
    if (!audio?.ok) {
      await show(id, '语音', String(audio?.message || '读取语音失败'), '');
      return;
    }
    const file = join(tmpdir(), `mactranslate-voice-${randomUUID()}.wav`);
    let transcript: VoiceTranscription;
    try {
      await writeFile(file, Buffer.from(audio.wav, 'base64'));
      transcript = await transcribeVoiceFile(file);
    } finally {
      await rm(file, { force: true });
    }
    if (contents.isDestroyed()) return;
    if (!transcript.ok || !transcript.text) {
      await show(id, '语音', transcript.message || '没有识别出文字', '');
      return;
    }
    const translated = await translateItems([
      { id: 'voice', text: transcript.text },
    ]);
    const result = translated.results[0];
    if (contents.isDestroyed()) return;
    await show(
      id,
      `语音 · ${result?.sourceLanguage || transcript.locale} → ${result?.targetLanguage || ''}`,
      transcript.text,
      result?.status === 'ok'
        ? result.translatedText || ''
        : result?.message || '翻译失败',
    );
  } catch {
    // The chat may have changed while the voice message was processed.
  } finally {
    const current = liveTargets.get(contents.id);
    if (current) current.voiceBusy = false;
  }
};

const retryLater = (target: LiveTarget, text: string) => {
  const attempts = (target.attempts.get(text) ?? 0) + 1;
  target.attempts.set(text, attempts);
  target.failedUntil.set(
    text,
    Date.now() + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (attempts - 1)),
  );
};

const translateMessages = async (
  service: string,
  contents: WebContents,
  target: LiveTarget,
  messages: ScannedMessage[],
) => {
  const texts = messages.map(message => String(message.text ?? '').trim());
  let timer: NodeJS.Timeout | undefined;
  try {
    const response = await Promise.race([
      translateItems(texts.map((text, index) => ({ id: String(index), text }))),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('timeout')),
          MESSAGE_BATCH_TIMEOUT_MS,
        );
      }),
    ]);
    const byId = new Map(
      (response.results ?? []).map(result => [String(result.id), result]),
    );
    const apply: Array<{
      wanted: ScannedMessage;
      translated: TranslationResult;
    }> = [];
    for (let index = 0; index < texts.length; index += 1) {
      const text = texts[index];
      const result = byId.get(String(index));
      if (result?.status === 'ok') {
        target.attempts.delete(text);
        target.cache.set(text, result);
        rememberGlobal(text, result);
      } else {
        retryLater(target, text);
        // Language pack / macOS version notes are shown until it works.
        if (
          result?.status !== 'languagePackRequired' &&
          result?.status !== 'unsupportedSystem'
        ) {
          continue;
        }
      }
      apply.push({ wanted: messages[index], translated: result });
    }
    if (apply.length > 0 && !contents.isDestroyed()) {
      await contents.executeJavaScript(applyScript(service, apply), true);
    }
  } catch {
    for (const text of texts) retryLater(target, text);
  } finally {
    clearTimeout(timer);
    for (const text of texts) target.inFlight.delete(text);
    target.batchesInFlight -= 1;
    if (liveTargets.get(contents.id) === target) {
      startTranslations(service, contents, target);
    }
  }
};

// Up to MESSAGE_BATCHES requests at once, each with up to MESSAGE_BATCH_TEXTS
// messages; when one finishes the next messages near the screen start.
const startTranslations = (
  service: string,
  contents: WebContents,
  target: LiveTarget,
) => {
  while (
    target.batchesInFlight < MESSAGE_BATCHES &&
    target.messageQueue.length > 0 &&
    !contents.isDestroyed()
  ) {
    const batch: ScannedMessage[] = [];
    let chars = 0;
    while (target.messageQueue.length > 0 && batch.length < MESSAGE_BATCH_TEXTS) {
      const message = target.messageQueue[0];
      const text = String(message.text ?? '').trim();
      if (batch.length > 0 && chars + text.length > MESSAGE_BATCH_CHARS) break;
      target.messageQueue.shift();
      if (!text || target.inFlight.has(text)) continue;
      target.inFlight.add(text);
      batch.push(message);
      chars += text.length;
    }
    if (batch.length === 0) continue;
    target.batchesInFlight += 1;
    void translateMessages(service, contents, target, batch);
  }
};

const processTarget = async (service: string, contents: WebContents) => {
  const target = liveTargets.get(contents.id);
  if (!target || target.messageBusy || contents.isDestroyed()) return;
  target.messageBusy = true;
  try {
    const scanned = await contents.executeJavaScript(scanScript(service), true);
    const messages: ScannedMessage[] = Array.isArray(scanned) ? scanned : [];
    const queue: ScannedMessage[] = [];
    const queued = new Set<string>();
    const known: Array<{
      wanted: ScannedMessage;
      translated: TranslationResult;
    }> = [];
    const now = Date.now();
    for (const message of messages) {
      const text = String(message?.text ?? '').trim();
      if (!translatableText(text) || message.hasTranslation) continue;
      const cached = target.cache.get(text) ?? globalTranslations.get(text);
      if (cached?.status === 'ok') {
        known.push({ wanted: message, translated: cached });
        continue;
      }
      if (
        target.inFlight.has(text) ||
        queued.has(text) ||
        (target.failedUntil.get(text) ?? 0) > now
      ) {
        continue;
      }
      queued.add(text);
      queue.push(message);
    }
    if (known.length > 0) {
      await contents.executeJavaScript(applyScript(service, known), true);
    }
    // Only what is near the screen now, messages on screen first; messages
    // scrolled away wait until they are near the screen again.
    target.messageQueue = [
      ...queue.filter(message => message.onScreen),
      ...queue.filter(message => !message.onScreen),
    ];
    startTranslations(service, contents, target);
  } catch {
    // Ignore transient page errors; the next poll retries.
  } finally {
    const current = liveTargets.get(contents.id);
    if (current) current.messageBusy = false;
  }
};

// Signal runs its own preload, so the page-wide Chinese guard that every other
// service page gets from webview/recipe is injected into it here.
let pageGuardSource: string | null | undefined;
const pageGuardScript = () => {
  if (pageGuardSource === undefined) {
    try {
      const code = readFileSync(
        join(__dirname, '..', '..', 'webview', 'chinese-send-guard.js'),
        'utf8',
      );
      pageGuardSource = `(()=>{const module={exports:{}};const exports=module.exports;\n${code}\n})();`;
    } catch {
      pageGuardSource = null;
    }
  }
  return pageGuardSource;
};
const guardedContents = new WeakSet<WebContents>();
const armPageGuard = (contents: WebContents) => {
  if (guardedContents.has(contents)) return;
  guardedContents.add(contents);
  const inject = () => {
    const script = pageGuardScript();
    if (!script || contents.isDestroyed()) return;
    contents.executeJavaScript(script).catch(() => {});
  };
  inject();
  contents.on('dom-ready', inject);
};

export const armLiveMessageTranslation = (
  service: string,
  contents: WebContents,
) => {
  if (contents.isDestroyed()) return;
  if (service === 'signal') armPageGuard(contents);
  let target = liveTargets.get(contents.id);
  if (!target) {
    target = {
      contents,
      messageTimer: null,
      composerTimer: null,
      messageBusy: false,
      messageQueue: [],
      inFlight: new Set(),
      batchesInFlight: 0,
      attempts: new Map(),
      composerBusy: false,
      composerQueued: false,
      composerKickTimer: null,
      inputListener: null,
      cache: new Map(),
      failedUntil: new Map(),
      composerText: '',
      composerTextAt: 0,
      finalInFlight: '',
      finalTried: '',
      finalResult: null,
      voiceBusy: false,
      voiceDone: new Set(),
    };
    liveTargets.set(contents.id, target);
  }
  if (!target.messageTimer) {
    void processTarget(service, contents);
    target.messageTimer = setInterval(() => {
      void processTarget(service, contents);
      void processVoices(service, contents);
    }, MESSAGE_POLL_MS);
  }
  if (!target.composerTimer) {
    void processComposer(service, contents);
    target.composerTimer = setInterval(() => {
      void processComposer(service, contents);
    }, COMPOSER_POLL_MS);
  }
  if (!target.inputListener) {
    const listener = () => scheduleComposer(service, contents);
    target.inputListener = listener;
    contents.on('before-input-event', listener);
  }
};

export const stopLiveMessageTranslation = (contentsId: number) => {
  const target = liveTargets.get(contentsId);
  if (target?.messageTimer) clearInterval(target.messageTimer);
  if (target?.composerTimer) clearInterval(target.composerTimer);
  if (target?.composerKickTimer) clearTimeout(target.composerKickTimer);
  if (target?.inputListener && !target.contents.isDestroyed()) {
    target.contents.removeListener('before-input-event', target.inputListener);
  }
  liveTargets.delete(contentsId);
};
