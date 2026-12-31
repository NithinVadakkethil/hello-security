import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ClientsPage from '../src/app/dashboard/clients/page';
import { apiClient } from '../src/app/lib/axios';

jest.mock('next/link', () => {
  return ({ children, href }: any) => <a href={href}>{children}</a>;
});

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => '/dashboard/clients',
}));

jest.mock('../src/app/lib/axios', () => ({
  apiClient: {
    get: jest.fn(),
    patch: jest.fn(),
  },
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { error: jest.fn(), success: jest.fn() },
}));

describe('ClientsPage — Active clients sorted first', () => {
  it('sorts active clients before inactive clients regardless of subscriptionStatus and preserves createdAt desc within each group', async () => {
    (apiClient.get as jest.Mock).mockResolvedValue({
      data: {
        items: [
          {
            id: 'c-inactive-newest',
            clientCode: 'CL-001',
            companyName: 'Inactive ActiveSub Corp',
            email: 'inactive1@example.com',
            subscriptionStatus: 'ACTIVE',
            identificationMethod: 'QR',
            maxEmployees: 10,
            maxCheckpoints: 10,
            isActive: false,
            createdAt: '2026-12-28T10:00:00.000Z',
          },
          {
            id: 'c-active-older',
            clientCode: 'CL-002',
            companyName: 'Active Trial Older LLC',
            email: 'active2@example.com',
            subscriptionStatus: 'TRIAL',
            identificationMethod: 'QR',
            maxEmployees: 10,
            maxCheckpoints: 10,
            isActive: true,
            createdAt: '2026-12-20T10:00:00.000Z',
          },
          {
            id: 'c-active-newer',
            clientCode: 'CL-003',
            companyName: 'Active Paid Newer LLC',
            email: 'active1@example.com',
            subscriptionStatus: 'ACTIVE',
            identificationMethod: 'QR',
            maxEmployees: 10,
            maxCheckpoints: 10,
            isActive: true,
            createdAt: '2026-12-25T10:00:00.000Z',
          },
          {
            id: 'c-missing-status',
            clientCode: 'CL-004',
            companyName: 'Unknown Status Co',
            email: 'unknown@example.com',
            subscriptionStatus: 'ACTIVE',
            identificationMethod: 'QR',
            maxEmployees: 10,
            maxCheckpoints: 10,
            isActive: undefined,
            createdAt: '2026-12-22T10:00:00.000Z',
          },
        ],
        pagination: { totalPages: 1 },
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ClientsPage />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Active Paid Newer LLC')).toBeTruthy();
    });

    const rows = screen.getAllByRole('row').slice(1); // skip header row
    const namesInOrder = rows.map((r) => r.textContent || '');

    expect(namesInOrder[0]).toContain('Active Paid Newer LLC');
    expect(namesInOrder[1]).toContain('Active Trial Older LLC');
    expect(namesInOrder[2]).toContain('Inactive ActiveSub Corp');
    expect(namesInOrder[3]).toContain('Unknown Status Co');
  });
});
