import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ClientDetailsPage from '../src/app/dashboard/clients/[id]/page';
import { apiClient } from '../src/app/lib/axios';

jest.mock('next/link', () => {
  return ({ children, href }: any) => <a href={href}>{children}</a>;
});

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'client-kaizen-1' }),
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock('../src/app/lib/axios', () => ({
  apiClient: {
    get: jest.fn(),
  },
}));

describe('ClientDetailsPage — Group Users by Role', () => {
  it('renders categories in exact required order regardless of API order, deduplicates IDs, and uses authoritative role only', async () => {
    (apiClient.get as jest.Mock).mockResolvedValue({
      data: {
        id: 'client-kaizen-1',
        clientCode: 'CL-001',
        companyName: 'Kaizen RT 11',
        email: 'client@kaizen.com',
        subscriptionStatus: 'ACTIVE',
        identificationMethod: 'QR',
        maxEmployees: 50,
        isActive: true,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        users: [
          { id: 'u-clean', email: 'admin.looking@kaizen.com', role: 'CLEANER', isActive: true, lastLogin: null },
          { id: 'u-sec-1', email: 'guard1@kaizen.com', role: 'SECURITY', isActive: true, lastLogin: '2026-12-20T08:00:00.000Z' },
          { id: 'u-sup', email: 'sup@kaizen.com', role: 'SUPERVISOR', isActive: true, lastLogin: null },
          { id: 'u-admin', email: 'owner@kaizen.com', role: 'CLIENT_ADMIN', isActive: true, lastLogin: null },
          { id: 'u-sec-2', email: 'guard2@kaizen.com', role: 'SECURITY', isActive: false, lastLogin: null },
          { id: 'u-sec-1', email: 'guard1@kaizen.com', role: 'SECURITY', isActive: true, lastLogin: null },
          { id: 'u-tech', email: 'tech@kaizen.com', role: 'TECHNICIAN', isActive: true, lastLogin: null },
        ],
        _count: { employees: 6, sites: 1, shifts: 2, patrolRoutes: 3 },
        auditLogs: [],
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ClientDetailsPage />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('owner@kaizen.com')).toBeTruthy();
    });

    const headings = screen
      .getAllByRole('heading', { level: 4 })
      .map((el) => el.textContent);

    expect(headings).toEqual([
      'CLIENT ADMIN',
      'MANAGER',
      'SUPERVISOR',
      'SECURITY',
      'TECHNICIAN',
      'CLEANER',
    ]);

    const bodyText = document.body.textContent || '';
    const adminIdx = bodyText.indexOf('owner@kaizen.com');
    const managerEmptyIdx = bodyText.indexOf('MANAGER');
    const supIdx = bodyText.indexOf('sup@kaizen.com');
    const sec1Idx = bodyText.indexOf('guard1@kaizen.com');
    const sec2Idx = bodyText.indexOf('guard2@kaizen.com');
    const techIdx = bodyText.indexOf('tech@kaizen.com');
    const cleanIdx = bodyText.indexOf('admin.looking@kaizen.com');

    expect(adminIdx).toBeGreaterThan(-1);
    expect(adminIdx).toBeLessThan(managerEmptyIdx);
    expect(managerEmptyIdx).toBeLessThan(supIdx);
    expect(supIdx).toBeLessThan(sec1Idx);
    expect(sec1Idx).toBeLessThan(sec2Idx);
    expect(sec2Idx).toBeLessThan(techIdx);
    expect(techIdx).toBeLessThan(cleanIdx);

    // Deduplicated guard1 appears once
    expect(screen.getAllByText('guard1@kaizen.com')).toHaveLength(1);
    // Empty MANAGER category handled cleanly
    expect(screen.getByText('No users in this role.')).toBeTruthy();
  });
});
