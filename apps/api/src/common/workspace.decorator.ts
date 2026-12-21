import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { WorkspaceRequest } from './workspace.guard';

/** The workspace id resolved by WorkspaceGuard (always set when a handler runs). */
export const WorkspaceId = createParamDecorator((_data: unknown, ctx: ExecutionContext): string => {
  return ctx.switchToHttp().getRequest<WorkspaceRequest>().workspaceId as string;
});
