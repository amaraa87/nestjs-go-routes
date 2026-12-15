import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';

/** Stands in for real authentication. It is here to show that guards still run. */
@Injectable()
export class ReportsGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    if (request.headers.authorization !== 'Bearer demo-token') {
      throw new UnauthorizedException();
    }
    request.user = { id: 42, name: 'Demo User' };
    return true;
  }
}
