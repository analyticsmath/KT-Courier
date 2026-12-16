-- Adds a configurable merchant order allowance; existing plan records are unchanged.
ALTER TYPE "SubscriptionBenefitType" ADD VALUE 'STORE_ORDER_QUOTA';
