import androidDev from './android-dev.json' with { type: 'json' };
import browserOpen from './browser-open.json' with { type: 'json' };
import diagnostics from './diagnostics.json' with { type: 'json' };
import dockerCompose from './docker-compose.json' with { type: 'json' };
import flutter from './flutter.json' with { type: 'json' };
import gitHost from './git-host.json' with { type: 'json' };
import iosDev from './ios-dev.json' with { type: 'json' };

/** Starter palettes seeded into every HostBridge library. Raw JSON; the core validates them. */
export const builtinPalettes: unknown[] = [diagnostics, gitHost, dockerCompose, iosDev, androidDev, flutter, browserOpen];
