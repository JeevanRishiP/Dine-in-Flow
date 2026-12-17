import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { Permission, ErrorCode, FeatureKey } from '@dineflow/contracts';
import { RequireFeature } from '../entitlements/require-feature.decorator.js';
import { domainError } from '../../common/errors/domain-error.js';
import {
  Require,
  CurrentUser,
  type CustomerJwtPayload,
} from '../../common/decorators/auth.decorators.js';
import { CustomerOtpService } from './customer-otp.service.js';

function assertCustomerPrincipal(
  user: CustomerJwtPayload | { type?: string },
): asserts user is CustomerJwtPayload {
  if (!user || user.type !== 'customer_access') {
    throw domainError(
      ErrorCode.FORBIDDEN,
      'Dining profiles belong strictly to the customer account and cannot be accessed by restaurant owner or staff.',
      403,
    );
  }
}

/**
 * Customer Profile Customization Defaults Controller.
 * All routes under /v1/customer/profiles (mapped from /api/v1/customer/profiles).
 */
@Controller('customer/profiles')
@RequireFeature(FeatureKey.SAVED_TASTE_PROFILES)
export class CustomerProfilesController {
  constructor(private readonly otpService: CustomerOtpService) {}

  @Require(Permission.CUSTOMER_READ)
  @Get(':profileId/customization-defaults')
  getCustomizationDefaults(
    @CurrentUser() user: CustomerJwtPayload,
    @Param('profileId', ParseUUIDPipe) profileId: string,
  ) {
    assertCustomerPrincipal(user);
    return this.otpService.getProfileCustomizationDefaults(user.org, user.sub, profileId);
  }
}
