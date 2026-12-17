import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCode, FeatureKey } from '@dineflow/contracts';
import { domainError } from '../../common/errors/domain-error.js';
import { EntitlementsService } from './entitlements.service.js';
import { REQUIRE_FEATURE_KEY } from './require-feature.decorator.js';

interface FeatureGuardUser {
  type?: string;
  org?: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pickOutletIdFromRequest(req: {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
}): string | null {
  const candidates = [
    req.query?.['outlet_id'],
    req.query?.['outletId'],
    typeof req.body === 'object' && req.body !== null
      ? (req.body as Record<string, unknown>)['outlet_id']
      : undefined,
    typeof req.body === 'object' && req.body !== null
      ? (req.body as Record<string, unknown>)['outletId']
      : undefined,
    req.params?.['outletId'],
    req.params?.['outlet_id'],
  ];

  for (const val of candidates) {
    if (typeof val === 'string' && UUID_REGEX.test(val.trim())) {
      return val.trim();
    }
  }
  return null;
}

@Injectable()
export class FeatureGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlementsService: EntitlementsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredFeatures = this.reflector.getAllAndOverride<FeatureKey[] | undefined>(
      REQUIRE_FEATURE_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredFeatures || requiredFeatures.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      user?: FeatureGuardUser;
      params?: Record<string, unknown>;
      query?: Record<string, unknown>;
      body?: unknown;
    }>();

    let orgId: string | null = null;
    const user = request.user;

    if (user?.type === 'staff' || user?.type === 'guest_session') {
      orgId = user.org ?? null;
    } else if (user?.org) {
      orgId = user.org;
    } else {
      const outletId = pickOutletIdFromRequest(request);
      if (outletId) {
        orgId = await this.entitlementsService.resolveOrgIdByOutlet(outletId);
      }
    }

    if (!orgId) {
      const firstFeature = requiredFeatures[0]!;
      throw domainError(
        ErrorCode.FEATURE_NOT_ENABLED,
        `Feature ${firstFeature} is not enabled for this organization`,
        403,
        { feature: firstFeature },
      );
    }

    for (const featureKey of requiredFeatures) {
      await this.entitlementsService.assertFeatureEnabled(orgId, featureKey);
    }

    return true;
  }
}
