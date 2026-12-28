import { DatabaseService } from '../database.service.js';
import { UsersService } from '../users/users.service.js';
import { createBot } from './bot.js';
import { readBotToken, readDatabaseUrl, readMiniappUrl } from '../env.js';

let token: string;
let url: string;
let database: DatabaseService;
try {
  token = readBotToken(process.env);
  url = readMiniappUrl(process.env);
  database = new DatabaseService(readDatabaseUrl(process.env));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid bot environment.');
  process.exit(1);
}

const bot = createBot(token, url, new UsersService(database));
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
  await bot.start({ allowed_updates: ['message', 'my_chat_member'] });
} catch {
  console.error('Unable to start Telegram polling. Check the bot token and connectivity.');
  process.exitCode = 1;
} finally {
  await database.onApplicationShutdown();
}
