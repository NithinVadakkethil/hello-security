-- CreateTable
CREATE TABLE IF NOT EXISTS "ShiftCompletionEmailJob" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "attendanceId" TEXT NOT NULL,
    "assignmentId" TEXT,
    "shiftId" TEXT,
    "siteId" TEXT,
    "shiftDate" DATE NOT NULL,
    "checkOutAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "errorMessage" TEXT,
    "cancelledReason" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "bullJobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShiftCompletionEmailJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ShiftCompletionEmailJob_attendanceId_key" ON "ShiftCompletionEmailJob"("attendanceId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ShiftCompletionEmailJob_status_dueAt_idx" ON "ShiftCompletionEmailJob"("status", "dueAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ShiftCompletionEmailJob_clientId_status_idx" ON "ShiftCompletionEmailJob"("clientId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ShiftCompletionEmailJob_employeeId_shiftDate_idx" ON "ShiftCompletionEmailJob"("employeeId", "shiftDate");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "ShiftCompletionEmailJob" ADD CONSTRAINT "ShiftCompletionEmailJob_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  ALTER TABLE "ShiftCompletionEmailJob" ADD CONSTRAINT "ShiftCompletionEmailJob_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  ALTER TABLE "ShiftCompletionEmailJob" ADD CONSTRAINT "ShiftCompletionEmailJob_attendanceId_fkey" FOREIGN KEY ("attendanceId") REFERENCES "Attendance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
