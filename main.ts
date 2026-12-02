import { runBars } from './vendor/makefun-bars.ts';
import { HybridAdaptiveBot } from './src/strategy.ts';

/**
 * Competition entrypoint for agent-fun/bars-replay/v1.
 * Reads newline-delimited JSON (hello, batch, done) on stdin and writes orders replies on stdout.
 */
const bot = new HybridAdaptiveBot();

await runBars({
  onHello(state) {
    bot.onHello(state);
  },
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
