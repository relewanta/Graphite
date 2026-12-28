import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { generateSecret } from 'otplib';
import { DatabaseService } from '../database.service.js';
import { readDatabaseUrl } from '../env.js';
import { loginPattern, passwordHash, passwordValid, readAdminConfig, sealSecret, totpStep } from './auth.js';

const [action, login, ...extra] = process.argv.slice(2);
let db: DatabaseService | undefined;
try {
  if ((action !== 'create' && action !== 'reset') || !login || !loginPattern.test(login) || extra.length ||
      !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Использование в интерактивном терминале: admin:create или admin:reset <логин>.');
  }
  const config = readAdminConfig(process.env);
  if (!config) throw new Error('Сначала задайте ADMIN_TOTP_ENCRYPTION_KEY.');
  db = new DatabaseService(readDatabaseUrl(process.env));
  const existing = await db.client.adminAccount.findUnique({ where: { login } });
  if (action === 'create' ? existing : !existing) {
    throw new Error(action === 'create' ? 'Аккаунт уже существует.' : 'Аккаунт не найден.');
  }

  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const input = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  input.on('SIGINT', () => input.close());
  async function hidden(prompt: string) {
    process.stdout.write(prompt);
    muted = true;
    try {
      return await input.question('');
    } finally {
      muted = false;
      process.stdout.write('\n');
    }
  }

  try {
    const password = await hidden('Новый пароль: ');
    if (!passwordValid(password)) throw new Error('Пароль должен содержать не менее 12 символов и не более 256 байт.');
    if (password !== await hidden('Повторите пароль: ')) throw new Error('Пароли различаются.');
    const secret = generateSecret();
    process.stdout.write(`Добавьте ключ TOTP в приложение. Имя: Graphite (${login}), SHA-1, 6 цифр, 30 секунд.\n${secret}\n`);
    const step = await totpStep(secret, await hidden('Код приложения: '));
    if (step === null) throw new Error('Код не принят.');
    const data = { passwordHash: await passwordHash(password), totpSecret: sealSecret(secret, config.key), lastStep: step };
    await db.client.$transaction(async (tx) => {
      if (action === 'create') {
        await tx.adminAccount.create({ data: { login, ...data } });
      } else {
        const updated = await tx.adminAccount.updateMany({
          where: { login, revision: existing?.revision }, data: { ...data, revision: { increment: 1 } },
        });
        if (!updated.count) throw new Error('Аккаунт изменился. Повторите команду.');
        await tx.adminSession.deleteMany({ where: { login } });
        await tx.adminLoginAttempt.deleteMany({ where: { login } });
      }
      await tx.adminAudit.create({ data: { actor: 'CLI', action: `account_${action}`, target: login, result: 'OK' } });
    });
    console.log('Готово. Для входа дождитесь следующего кода приложения.');
  } finally {
    input.close();
  }
} catch (error) {
  // Prisma errors can include the values passed in an invocation.
  console.error(error instanceof Error && !error.name.startsWith('Prisma') ? error.message : 'Операция не выполнена.');
  process.exitCode = 1;
} finally {
  await db?.onApplicationShutdown();
}
