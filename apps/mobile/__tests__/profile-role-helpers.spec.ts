import { getRoleConfig, resolveProfileRole } from '../src/app/utils/role-helpers';

describe('Mobile Profile role resolution and badge config', () => {
  it('returns Supervisor for a Security Guard whose account role is SUPERVISOR', () => {
    const user = { role: 'SUPERVISOR', employee: { role: 'SECURITY' } };
    expect(resolveProfileRole(user)).toBe('SUPERVISOR');
    expect(getRoleConfig(resolveProfileRole(user)).label).toBe('Supervisor');
  });

  it('returns Supervisor for a Technician whose account role is SUPERVISOR', () => {
    const user = { role: 'SUPERVISOR', employee: { role: 'TECHNICIAN' } };
    expect(resolveProfileRole(user)).toBe('SUPERVISOR');
    expect(getRoleConfig(resolveProfileRole(user)).label).toBe('Supervisor');
  });

  it('returns Supervisor when employee.role is SUPERVISOR', () => {
    const user = { role: 'SECURITY', employee: { role: 'SUPERVISOR' } };
    expect(resolveProfileRole(user)).toBe('SUPERVISOR');
    expect(getRoleConfig(resolveProfileRole(user)).label).toBe('Supervisor');
  });

  it('returns Supervisor immediately after login when employee object is absent', () => {
    const user = { role: 'SUPERVISOR' };
    expect(resolveProfileRole(user)).toBe('SUPERVISOR');
    expect(getRoleConfig(resolveProfileRole(user)).label).toBe('Supervisor');
  });

  it('handles lowercase role strings for supervisors consistently', () => {
    const user = { role: 'supervisor', employee: { role: 'technician' } };
    expect(resolveProfileRole(user)).toBe('SUPERVISOR');
    expect(getRoleConfig(resolveProfileRole(user)).label).toBe('Supervisor');
  });

  it('preserves Security Guard for regular security guards', () => {
    const user = { role: 'SECURITY', employee: { role: 'SECURITY' } };
    expect(resolveProfileRole(user)).toBe('SECURITY');
    expect(getRoleConfig(resolveProfileRole(user)).label).toBe('Security Guard');
  });

  it('preserves Technician for regular technicians', () => {
    const user = { role: 'SECURITY', employee: { role: 'TECHNICIAN' } };
    expect(resolveProfileRole(user)).toBe('TECHNICIAN');
    expect(getRoleConfig(resolveProfileRole(user)).label).toBe('Technician');
  });

  it('preserves labels for other operational roles', () => {
    expect(getRoleConfig(resolveProfileRole({ role: 'CLEANER', employee: { role: 'CLEANER' } })).label).toBe('House Keeping');
    expect(getRoleConfig(resolveProfileRole({ role: 'SERVICE_ENGINEER', employee: { role: 'SERVICE_ENGINEER' } })).label).toBe('Service Engineer');
    expect(getRoleConfig(resolveProfileRole({ role: 'PLUMBER', employee: { role: 'PLUMBER' } })).label).toBe('Plumber');
    expect(getRoleConfig(resolveProfileRole({ role: 'LIFE_GUARD', employee: { role: 'LIFE_GUARD' } })).label).toBe('Lifeguard');
    expect(getRoleConfig(resolveProfileRole({ role: 'LIFEGUARD' })).label).toBe('Lifeguard');
  });

  it('falls back to Security Guard when user is null or undefined', () => {
    expect(resolveProfileRole(null)).toBe('SECURITY');
    expect(resolveProfileRole(undefined)).toBe('SECURITY');
    expect(getRoleConfig(resolveProfileRole(null)).label).toBe('Security Guard');
  });
});
