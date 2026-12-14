// Pump.fun 6H paper sprint bot: breadth-checked momentum rotation.
// Paper money only, deterministic, no network, no keys. See strategy.ts
// for the entry/exit rules and README.md for the reasoning.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
