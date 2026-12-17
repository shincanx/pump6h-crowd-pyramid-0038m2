// Pump.fun 6H Paper Trading entry: winner-pyramid with continuous skim.
// The grader runs `node /bot/main.ts`; strategy logic lives in strategy.ts and
// the wire protocol in the vendored SDK shim (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
