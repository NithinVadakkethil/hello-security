import { patrolSessionController } from '../patrol-session.controller';
import { patrolSessionService } from '../patrol-session.service';
import { patrolSessionRepository } from '../patrol-session.repository';
import { resolveEmployeeId } from '../../../common/auth/resolve-employee';
import { getSupervisorScope } from '../../../common/auth/supervisor-scope';
import { HttpStatus } from '../../../common/errors/HttpStatus';

jest.mock('../../../common/auth/resolve-employee', () => ({
  resolveEmployeeId: jest.fn(),
}));

jest.mock('../../../common/auth/supervisor-scope', () => ({
  getSupervisorScope: jest.fn(),
}));

jest.mock('../patrol-session.repository', () => ({
  patrolSessionRepository: {
    findFullById: jest.fn(),
    list: jest.fn(),
  },
}));

describe('PatrolSession history employee isolation', () => {
  const createRes = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(patrolSessionService, 'history').mockResolvedValue({
      sessions: [],
      pagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
    } as any);
  });

  it('scopes list() to authenticated SECURITY employee even when no employeeId query param is passed', async () => {
    (resolveEmployeeId as jest.Mock).mockResolvedValue('emp-a');
    const req: any = {
      user: { id: 'usr-a', tenantId: 'client-1', role: 'SECURITY', employeeId: 'emp-a' },
      query: { limit: '50' },
    };
    const res = createRes();
    const next = jest.fn();

    await patrolSessionController.list(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(patrolSessionService.history).toHaveBeenCalledWith(
      'client-1',
      expect.objectContaining({ employeeId: 'emp-a', supervisorScope: null }),
    );
  });

  it('ignores client-supplied employeeId for non-privileged roles on list() and history()', async () => {
    (resolveEmployeeId as jest.Mock).mockResolvedValue('emp-a');
    const req: any = {
      user: { id: 'usr-a', tenantId: 'client-1', role: 'TECHNICIAN', employeeId: 'emp-a' },
      query: { limit: '50', employeeId: 'emp-other' },
    };
    const res = createRes();
    const next = jest.fn();

    await patrolSessionController.list(req, res, next);
    await patrolSessionController.history(req, res, next);

    expect(patrolSessionService.history).toHaveBeenNthCalledWith(
      1,
      'client-1',
      expect.objectContaining({ employeeId: 'emp-a', supervisorScope: null }),
    );
    expect(patrolSessionService.history).toHaveBeenNthCalledWith(
      2,
      'client-1',
      expect.objectContaining({ employeeId: 'emp-a', supervisorScope: null }),
    );
  });

  it('preserves supervisorScope access for SUPERVISOR role', async () => {
    (getSupervisorScope as jest.Mock).mockReturnValue({ supervisedRole: 'SECURITY' });
    const req: any = {
      user: { id: 'usr-sup', tenantId: 'client-1', role: 'SUPERVISOR', supervisedRole: 'SECURITY' },
      query: { limit: '20' },
    };
    const res = createRes();
    const next = jest.fn();

    await patrolSessionController.list(req, res, next);

    expect(resolveEmployeeId).not.toHaveBeenCalled();
    expect(patrolSessionService.history).toHaveBeenCalledWith(
      'client-1',
      expect.objectContaining({
        employeeId: undefined,
        supervisorScope: { supervisedRole: 'SECURITY' },
      }),
    );
  });

  it('preserves admin query filtering for CLIENT_ADMIN', async () => {
    const req: any = {
      user: { id: 'usr-admin', tenantId: 'client-1', role: 'CLIENT_ADMIN' },
      query: { limit: '20', employeeId: 'emp-b' },
    };
    const res = createRes();
    const next = jest.fn();

    await patrolSessionController.list(req, res, next);

    expect(resolveEmployeeId).not.toHaveBeenCalled();
    expect(patrolSessionService.history).toHaveBeenCalledWith(
      'client-1',
      expect.objectContaining({ employeeId: 'emp-b', supervisorScope: null }),
    );
  });

  it('blocks a regular employee from reading another employee session via findById()', async () => {
    (resolveEmployeeId as jest.Mock).mockResolvedValue('emp-a');
    (patrolSessionRepository.findFullById as jest.Mock).mockResolvedValue({
      id: 'ps-other',
      clientId: 'client-1',
      assignment: { employeeId: 'emp-b' },
    });

    await expect(
      patrolSessionService.findById('ps-other', {
        id: 'usr-a',
        tenantId: 'client-1',
        role: 'SECURITY',
        employeeId: 'emp-a',
      } as any),
    ).rejects.toMatchObject({ statusCode: HttpStatus.FORBIDDEN });
  });
});
