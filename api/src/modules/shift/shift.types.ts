export interface MandatoryPatrolConfigInput {
  id?: string;
  sequence?: number;
  requiredTime: string;
  windowBefore?: number;
  windowAfter?: number;
}

export interface CreateShiftDto {
  name: string;
  startTime: string;
  endTime: string;
  mandatoryPatrols?: MandatoryPatrolConfigInput[];
  mandatoryPatrol1Time?: string | null;
  mandatoryPatrol1WindowBefore?: number;
  mandatoryPatrol1WindowAfter?: number;
  mandatoryPatrol2Time?: string | null;
  mandatoryPatrol2WindowBefore?: number;
  mandatoryPatrol2WindowAfter?: number;
  description?: string;
}

export interface UpdateShiftDto {
  name?: string;
  startTime?: string;
  endTime?: string;
  mandatoryPatrols?: MandatoryPatrolConfigInput[];
  mandatoryPatrol1Time?: string | null;
  mandatoryPatrol1WindowBefore?: number;
  mandatoryPatrol1WindowAfter?: number;
  mandatoryPatrol2Time?: string | null;
  mandatoryPatrol2WindowBefore?: number;
  mandatoryPatrol2WindowAfter?: number;
  description?: string;
  isActive?: boolean;
}
