import { SetMetadata } from '@nestjs/common';
import { FeatureKey } from '@dineflow/contracts';

export const REQUIRE_FEATURE_KEY = 'require_feature';

/**
 * Route/controller metadata decorator enforcing DB-driven tenant feature entitlements.
 */
export const RequireFeature = (...features: FeatureKey[]) =>
  SetMetadata(REQUIRE_FEATURE_KEY, features);
