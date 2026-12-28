import {
  BadRequestException, Body, Controller, Get, Header, HttpCode, Injectable, Param, ParseUUIDPipe, Post,
  Query, Req, Res, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AdminOperations } from './operations.js';
import { AdminAuth, loginPattern, sessionCookie } from './auth.js';
import type { AdminRequest } from './auth.js';
import { Broadcasts } from './broadcasts.js';
import { object, videoLimit } from './broadcast-content.js';
import type { Upload } from './broadcast-content.js';

interface SignedRequest extends AdminRequest {
  method: string;
  session: Awaited<ReturnType<AdminAuth['session']>>;
}

interface ResponseHeaders {
  setHeader(name: string, value: string): void;
}

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly auth: AdminAuth) {}

  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    http.getResponse<ResponseHeaders>().setHeader('Cache-Control', 'no-store');
    const req = http.getRequest<SignedRequest>();
    req.session = await this.auth.session(req.headers, req.method !== 'GET');
    return true;
  }
}

@Controller('api/admin')
export class AdminLoginController {
  constructor(private readonly auth: AdminAuth) {}

  @Post('login')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async login(@Req() req: AdminRequest, @Body() body: unknown, @Res({ passthrough: true }) res: ResponseHeaders) {
    if (typeof req.headers['content-type'] !== 'string' ||
        !/^application\/json(?:;|$)/i.test(req.headers['content-type'])) throw new BadRequestException();
    const { login, password, code } = object(body);
    if (typeof login !== 'string' || !loginPattern.test(login) ||
        typeof password !== 'string' || Buffer.byteLength(password) > 256 ||
        typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new BadRequestException('Проверьте логин, пароль и код.');
    const session = await this.auth.signIn(req, login, password, code);
    res.setHeader('Set-Cookie', sessionCookie(session.value));
    return { login: session.login, csrf: session.csrf };
  }
}

@Controller('api/admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly auth: AdminAuth, private readonly operations: AdminOperations, private readonly broadcasts: Broadcasts,
  ) {}

  @Get('session')
  session(@Req() req: SignedRequest) {
    return { login: req.session.login, csrf: req.session.csrf };
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: SignedRequest, @Body() body: unknown, @Res({ passthrough: true }) res: ResponseHeaders) {
    const { all } = object(body);
    if (typeof all !== 'boolean') throw new BadRequestException();
    await this.auth.signOut(req.session, all);
    res.setHeader('Set-Cookie', sessionCookie());
    return { ok: true };
  }

  @Get('users')
  search(@Query('q') raw: unknown) {
    const query = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^@/, '') : '';
    if (!/^[a-z0-9_]{1,32}$/.test(query)) throw new BadRequestException('Введите Telegram ID или username.');
    return this.operations.search(query);
  }

  @Get('users/:id')
  user(@Param('id', ParseUUIDPipe) id: string) {
    return this.operations.user(id.toLowerCase());
  }

  @Post('users/:id/grants/:operation')
  grant(@Req() req: SignedRequest, @Param('id', ParseUUIDPipe) id: string,
    @Param('operation', ParseUUIDPipe) operation: string, @Body() body: unknown) {
    const { kind, amount } = object(body);
    if ((kind !== 'days' && kind !== 'gigabytes') || typeof amount !== 'number' ||
        !Number.isSafeInteger(amount) || amount < 1 || (kind === 'days' && amount > 3_650)) {
      throw new BadRequestException('Введите положительное целое количество. Максимум за операцию — 3650 дней.');
    }
    return this.operations.grant(req.session.login, operation.toLowerCase(), id.toLowerCase(),
      kind, amount, this.auth.checkHost(req.headers).squad);
  }

  @Get('problems')
  problems() {
    return this.operations.problems();
  }

  @Post('orders/:id/:action')
  @HttpCode(200)
  order(@Req() req: SignedRequest, @Param('id', ParseUUIDPipe) id: string, @Param('action') action: string,
    @Body() body: unknown) {
    if (action !== 'recheck' && action !== 'close') throw new BadRequestException();
    if (action === 'close' && object(body).confirmed !== true) throw new BadRequestException('Подтвердите закрытие.');
    return this.operations.order(req.session.login, id.toLowerCase(), action);
  }

  @Get('audit')
  audit() {
    return this.operations.audit();
  }

  @Get('broadcasts')
  campaigns() {
    return this.broadcasts.list();
  }

  @Get('broadcasts/:id')
  campaign(@Param('id', ParseUUIDPipe) id: string) {
    return this.broadcasts.status(id.toLowerCase());
  }

  @Post('broadcasts/:id')
  @UseInterceptors(FileInterceptor('media', { limits: { fileSize: videoLimit + 1, files: 1, fields: 1, parts: 3, fieldSize: 64_000 } }))
  upload(@Req() req: SignedRequest, @Param('id', ParseUUIDPipe) id: string,
    @Body('details') details: unknown, @UploadedFile() upload?: Upload) {
    if (typeof details !== 'string') throw new BadRequestException('Укажите содержание рассылки.');
    return this.broadcasts.create(id.toLowerCase(), req.session.login, details, upload);
  }

  @Post('broadcasts/:id/test')
  test(@Param('id', ParseUUIDPipe) id: string) {
    return this.broadcasts.test(id.toLowerCase());
  }

  @Post('broadcasts/:id/launch')
  launch(@Req() req: SignedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const { audience, confirmed } = object(body);
    if ((audience !== 'all' && audience !== 'active') || confirmed !== true) {
      throw new BadRequestException('Подтвердите запуск рассылки.');
    }
    return this.broadcasts.launch(id.toLowerCase(), req.session.login, audience);
  }
}
