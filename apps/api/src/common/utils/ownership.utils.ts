import { ErrorCode } from '@dineflow/contracts';
import { domainError } from '../errors/domain-error.js';
import type { CustomerJwtPayload, GuestSessionJwtPayload } from '../../modules/auth/token.service.js';

export interface CustomerAccessScope {
  sessionId?: string;
  customerId?: string;
  tempCustomerId?: string;
}

export interface OrderOwnershipFields {
  session_id?: string | null;
  customer_id?: string | null;
  session_customer_id?: string | null;
  temp_customer_id?: string | null;
  session_temp_customer_id?: string | null;
  table_sharing_mode?: string | null;
  is_session_check?: boolean;
}

/**
 * Ensures a route gated for signed-in customer accounts (/me/*, /auth/customer/profile, etc.)
 * is never invoked by staff or anonymous guest_session principals even when unit tests
 * bypass RbacGuard or ROLE_PERMISSIONS includes CUSTOMER_READ.
 */
export function assertCustomerAccountPrincipal(
  user: CustomerJwtPayload | { type?: string } | undefined | null,
): asserts user is CustomerJwtPayload {
  if (!user || user.type !== 'customer_access' || !('sub' in user) || !user.sub) {
    throw domainError(
      ErrorCode.FORBIDDEN,
      'Customer account authentication is required for this endpoint.',
      403,
    );
  }
}

/**
 * Derive an ownership verification scope from a verified guest-session or customer JWT.
 */
export function toCustomerAccessScope(
  user: GuestSessionJwtPayload | CustomerJwtPayload,
): CustomerAccessScope {
  if (user.type === 'guest_session') {
    return {
      sessionId: user.sessionId,
      customerId: user.customerId,
      tempCustomerId: user.tempCustomerId,
    };
  }
  return { customerId: user.sub };
}

/**
 * Verify that an order / session / payment belongs to the caller's verified scope.
 * Throws 403 FORBIDDEN on mismatch to prevent cross-table and cross-customer IDOR.
 *
 * Security Invariant (S1/S5A):
 * If the record carries an explicit diner owner (`customer_id` or `temp_customer_id`),
 * NEVER fall back to `session_id` or session-level owner IDs. This stops co-seated diners
 * on shared/communal tables from viewing, snoozing, paying, or mutating another diner's orders.
 */
export function assertCustomerAccessScope(
  scope: CustomerAccessScope | undefined,
  record: OrderOwnershipFields,
): void {
  if (!scope) return;

  const isCommunal = record.table_sharing_mode === 'SHARED_COMMUNAL';
  const hasExplicitOwner = Boolean(record.customer_id || record.temp_customer_id);

  if (record.customer_id) {
    if (scope.customerId && record.customer_id === scope.customerId) {
      return;
    }
    throw domainError(ErrorCode.FORBIDDEN, 'You do not have permission to access this resource.', 403);
  }

  if (record.temp_customer_id) {
    if (scope.tempCustomerId && record.temp_customer_id === scope.tempCustomerId) {
      return;
    }
    throw domainError(ErrorCode.FORBIDDEN, 'You do not have permission to access this resource.', 403);
  }

  if (hasExplicitOwner) {
    throw domainError(ErrorCode.FORBIDDEN, 'You do not have permission to access this resource.', 403);
  }

  // Only fall back to session-level attribution when the row has neither customer_id nor temp_customer_id.
  // In SHARED_COMMUNAL mode, block session_id fallback on non-session records (orders/payments/reviews).
  if (isCommunal && !record.is_session_check) {
    if (scope.customerId && record.session_customer_id === scope.customerId && !scope.tempCustomerId) {
      return;
    }
    if (scope.tempCustomerId && record.session_temp_customer_id === scope.tempCustomerId) {
      return;
    }
    throw domainError(ErrorCode.FORBIDDEN, 'You do not have permission to access this communal resource.', 403);
  }

  if (scope.customerId) {
    if (record.session_customer_id === scope.customerId) {
      return;
    }
    if (!scope.sessionId && !scope.tempCustomerId) {
      throw domainError(ErrorCode.FORBIDDEN, 'You do not have permission to access this resource.', 403);
    }
  }

  if (scope.tempCustomerId && record.session_temp_customer_id === scope.tempCustomerId) {
    return;
  }

  if (scope.sessionId) {
    if (record.session_id === scope.sessionId) {
      return;
    }
    throw domainError(ErrorCode.FORBIDDEN, 'Access denied for this table session.', 403);
  }

  throw domainError(ErrorCode.FORBIDDEN, 'You do not have permission to access this resource.', 403);
}

