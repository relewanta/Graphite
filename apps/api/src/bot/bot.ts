import type { UsersService } from '../users/users.service.js';
import { Bot, InlineKeyboard } from 'grammy';

export function createBot(token: string, miniappUrl: string, users?: UsersService) {
  const bot = new Bot(token);
  bot.on('my_chat_member', async (context) => {
    const update = context.myChatMember;
    if (update.chat.type !== 'private') return;
    const status = update.new_chat_member.status;
    if (status === 'kicked' || status === 'member') {
      const now = new Date(update.date * 1_000);
      await users?.observeTelegram(update.chat.id, update.from.username ?? null, now);
      await users?.updateTelegramBlock(String(update.chat.id), status === 'kicked', now);
    }
  });
  bot.command('start', async (context) => {
    if (context.chat.type === 'private' && context.message && context.from) {
      const now = new Date(context.message.date * 1_000);
      await users?.observeTelegram(context.from.id, context.from.username ?? null, now);
      await users?.updateTelegramBlock(String(context.from.id), false, now);
      const keyboard = new InlineKeyboard().webApp('Открыть Graphite', miniappUrl);
      await context.reply('Добро пожаловать в Graphite!', { reply_markup: keyboard });
    }
  });
  return bot;
}
