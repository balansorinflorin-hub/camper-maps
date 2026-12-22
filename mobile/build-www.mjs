// Copies the web app (the repository root) into www/, which Capacitor packs into the Android app.
import { cpSync, rmSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const here = fileURLToPath(new URL('.', import.meta.url));
const www = join(here, 'www');
rmSync(www, { recursive: true, force: true });
mkdirSync(www);
for (const f of ['index.html', 'manifest.webmanifest', 'css', 'js', 'icons', 'vendor', 'data']) cpSync(join(here, '..', f), join(www, f), { recursive: true });
