import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, ipcMain } from 'electron';

// Which translation outgoing Chinese uses: Gemini (default) or Google.
// Chosen in the app menu (发送翻译) and kept in the user data folder.
export type ComposerEngine = 'gemini' | 'google';

let engine: ComposerEngine | undefined;
const engineFile = () =>
  join(app.getPath('userData'), 'composer-engine.json');

export const getComposerEngine = (): ComposerEngine => {
  if (engine) return engine;
  try {
    const saved = JSON.parse(readFileSync(engineFile(), 'utf8'));
    engine = saved?.engine === 'google' ? 'google' : 'gemini';
  } catch {
    engine = 'gemini';
  }
  return engine;
};

export const setComposerEngine = (value: unknown): ComposerEngine => {
  engine = value === 'google' ? 'google' : 'gemini';
  try {
    writeFileSync(engineFile(), JSON.stringify({ engine }));
  } catch {
    // Kept for this run only when the folder is not writable.
  }
  return engine;
};

ipcMain.handle('composer-engine:get', () => getComposerEngine());
ipcMain.handle('composer-engine:set', (_event, value) =>
  setComposerEngine(value),
);
