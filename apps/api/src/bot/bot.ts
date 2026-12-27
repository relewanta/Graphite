import { Bot, InlineKeyboard } from 'grammy';

export function createBot(token: string, miniappUrl: string) {
  const bot = new Bot(token);
  bot.command('start', async (context) => {
    if (context.chat.type === 'private') {
      const keyboard = new InlineKeyboard().webApp('Открыть Graphite', miniappUrl);
      await context.reply('Добро пожаловать в Graphite!', { reply_markup: keyboard });
    }
  });
  return bot;
}
