-- AlterTable GuardAssignment: Add useCustomMandatoryPatrols flag (default false preserves all legacy assignments)
ALTER TABLE "GuardAssignment" ADD COLUMN IF NOT EXISTS "useCustomMandatoryPatrols" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable PatrolSession: Add optional mandatoryPatrolConfigId for deterministic patrol-to-schedule mapping
ALTER TABLE "PatrolSession" ADD COLUMN IF NOT EXISTS "mandatoryPatrolConfigId" TEXT;
CREATE INDEX IF NOT EXISTS "PatrolSession_mandatoryPatrolConfigId_idx" ON "PatrolSession"("mandatoryPatrolConfigId");
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PatrolSession_mandatoryPatrolConfigId_fkey'
  ) THEN
    ALTER TABLE "PatrolSession" ADD CONSTRAINT "PatrolSession_mandatoryPatrolConfigId_fkey" FOREIGN KEY ("mandatoryPatrolConfigId") REFERENCES "MandatoryPatrolConfig"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- CreateTable GuardAssignmentMandatoryPatrol
CREATE TABLE IF NOT EXISTS "GuardAssignmentMandatoryPatrol" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "mandatoryPatrolConfigId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GuardAssignmentMandatoryPatrol_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "GuardAssignmentMandatoryPatrol_assignmentId_mandatoryPatrolConfigId_key" ON "GuardAssignmentMandatoryPatrol"("assignmentId", "mandatoryPatrolConfigId");
CREATE INDEX IF NOT EXISTS "GuardAssignmentMandatoryPatrol_assignmentId_idx" ON "GuardAssignmentMandatoryPatrol"("assignmentId");
CREATE INDEX IF NOT EXISTS "GuardAssignmentMandatoryPatrol_mandatoryPatrolConfigId_idx" ON "GuardAssignmentMandatoryPatrol"("mandatoryPatrolConfigId");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'GuardAssignmentMandatoryPatrol_assignmentId_fkey'
  ) THEN
    ALTER TABLE "GuardAssignmentMandatoryPatrol" ADD CONSTRAINT "GuardAssignmentMandatoryPatrol_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "GuardAssignment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'GuardAssignmentMandatoryPatrol_mandatoryPatrolConfigId_fkey'
  ) THEN
    ALTER TABLE "GuardAssignmentMandatoryPatrol" ADD CONSTRAINT "GuardAssignmentMandatoryPatrol_mandatoryPatrolConfigId_fkey" FOREIGN KEY ("mandatoryPatrolConfigId") REFERENCES "MandatoryPatrolConfig"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
