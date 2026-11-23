import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { CheckInCreateReq, Routes } from '@yunling/contracts';
import { CurrentUser, Guarded, type AuthUser } from '../../common/auth';
import { ZodPipe } from '../../common/zod.pipe';
import { CheckInService } from './check-in.service';

/** HTTP 适配器。RuntimeService 在兼容路由入口中复用同一服务。 */
@Controller()
export class CheckInController {
  constructor(private readonly service: CheckInService) {}

  @Guarded(Routes.checkInList)
  @Get(Routes.checkInList.path)
  list(@CurrentUser() user: AuthUser, @Query() query: Record<string, unknown>) {
    return this.service.list(this.actor(user), query);
  }

  @Guarded(Routes.checkInCreate)
  @Post(Routes.checkInCreate.path)
  create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CheckInCreateReq)) body: CheckInCreateReq) {
    return this.service.create(this.actor(user), body);
  }

  private actor(user: AuthUser) {
    return { account: user.sub, tenantId: user.tid, userId: user.sub, studentId: user.sub, roles: user.roles, purposes: user.purpose };
  }
}




