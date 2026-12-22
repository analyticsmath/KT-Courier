-- Preserve legacy review evidence while requiring a new reviewed version
-- when the maker or the independent approval cannot be established.
ALTER TABLE "ProviderPrivacyGovernance"
  ADD COLUMN "createdByUserId" TEXT,
  ADD COLUMN "reviewOperationId" TEXT,
  ADD COLUMN "reviewClassRevision" TEXT,
  ADD COLUMN "reviewNote" TEXT;

-- Store references to internal processing obligations; leave historical records unassessed.
ALTER TABLE "SensitiveDataClass" ADD COLUMN "governanceMetadata" JSONB;
