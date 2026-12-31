export interface CreateAssignmentDto {
  employeeId?: string;
  employeeIds?: string[];
  siteId: string;
  shiftId: string;
  assignmentType?: 'ROUTE' | 'DIRECT_CHECKPOINTS';
  patrolRouteId?: string;
  patrolRouteIds?: string[];
  gateIds?: string[];
  mandatoryPatrolConfigIds?: string[];
  employeeMandatoryPatrols?: Record<string, string[]>;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
}

export interface UpdateAssignmentDto {
  siteId?: string;
  shiftId?: string;
  assignmentType?: 'ROUTE' | 'DIRECT_CHECKPOINTS';
  patrolRouteId?: string;
  gateIds?: string[];
  mandatoryPatrolConfigIds?: string[];
  effectiveFrom?: Date;
  effectiveTo?: Date | null;
  isActive?: boolean;
}
