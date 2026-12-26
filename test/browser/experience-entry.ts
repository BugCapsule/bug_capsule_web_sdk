import * as sdk from '../../packages/web/src/index.js';
import * as ea from '../../packages/web/src/experience/index.js';
import * as rec from '../../packages/web/src/experience-recording/index.js';

(window as unknown as Record<string, unknown>).BC = sdk;
(window as unknown as Record<string, unknown>).EA = ea;
(window as unknown as Record<string, unknown>).EARec = rec;
