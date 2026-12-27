import { createBot } from './bot.js';
import { readBotToken, readMiniappUrl } from '../env.js';

let token: string;
let url: string;
try {
  token = readBotToken(process.env);
  url = readMiniappUrl(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid bot environment.');
  process.exit(1);
}

const bot = createBot(token, url);
bot.catch(() => console.error('Unable to handle a Telegram update.'));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void bot.stop().catch(() => {
      console.error('Unable to stop Telegram polling cleanly.');
      process.exitCode = 1;
    });
  });
}

try {
  await bot.start({ allowed_updates: ['message'] });
} catch {
  console.error('Unable to start Telegram polling. Check the bot token and connectivity.');
  process.exitCode = 1;
}
