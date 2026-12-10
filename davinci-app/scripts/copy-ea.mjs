// Publishes the MT5 EA next to the app so it can be downloaded from Settings.
import { copyFileSync } from 'node:fs';
copyFileSync(new URL('../../davinci-mt5/DaVinciSync.mq5', import.meta.url), new URL('../public/DaVinciSync.mq5', import.meta.url));
