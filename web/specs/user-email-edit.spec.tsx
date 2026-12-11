import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import UsersPage from '../src/app/dashboard/users/page';
import { apiClient } from '../src/app/lib/axios';
import { useAuthStore } from '../src/app/store/auth-store';

jest.mock('../src/app/lib/axios', () => ({
  apiClient: {
    get: jest.fn(),
    patch: jest.fn(),
    post: jest.fn(),
  },
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: {
    error: jest.fn(),
    success: jest.fn(),
  },
}));

jest.mock('../src/app/store/auth-store', () => ({
  useAuthStore: jest.fn(() => ({
    user: {
      id: 'admin-1',
      email: 'kaizen.peninsula1@helloorbit.com',
      role: 'CLIENT_ADMIN',
      tenantId: 'cmt45w6ib002lhprgwh3g7qhx',
    },
  })),
}));

(useAuthStore as unknown as { getState: () => any }).getState = () => ({
  setAuth: jest.fn(),
});

describe('UsersPage — Email Correction & Cache Invalidation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (apiClient.get as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        items: [
          {
            id: 'cmxehc4daort6hp9h4cxu6q70',
            email: 'bahaduj.peninsula1@helloorbit.com',
            role: 'SECURITY',
            clientId: 'cmt45w6ib002lhprgwh3g7qhx',
            employeeId: 'cmxehc4cvort2hp9hov8672g3',
            isActive: true,
            createdAt: '2026-10-01T10:00:00.000Z',
            client: {
              id: 'cmt45w6ib002lhprgwh3g7qhx',
              companyName: 'KAIZEN - PENINSULA  1',
            },
            employee: {
              id: 'cmxehc4cvort2hp9hov8672g3',
              employeeNumber: 'EMP-000041',
              firstName: 'Kul Bahadur Damai',
              lastName: '',
              email: 'bahaduj.peninsula1@helloorbit.com',
            },
          },
        ],
        pagination: { totalPages: 1 },
      },
    });
    (apiClient.patch as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        id: 'cmxehc4daort6hp9h4cxu6q70',
        email: 'bahadur.peninsula1@helloorbit.com',
        employee: {
          id: 'cmxehc4cvort2hp9hov8672g3',
          email: 'bahadur.peninsula1@helloorbit.com',
        },
      },
    });
  });

  it('normalizes updated email and invalidates both user and employee React Query caches', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    render(
      <QueryClientProvider client={queryClient}>
        <UsersPage />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('bahaduj.peninsula1@helloorbit.com')).toBeTruthy();
      expect(screen.getByText(/Kul Bahadur Damai/i)).toBeTruthy();
      expect(screen.getByText(/EMP-000041/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }));

    const emailInput = screen.getByDisplayValue('bahaduj.peninsula1@helloorbit.com');
    fireEvent.change(emailInput, {
      target: { value: '  Bahadur.peninsula1@helloorbit.com  ' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Save Settings/i }));

    await waitFor(() => {
      expect(apiClient.patch).toHaveBeenCalledWith(
        '/users/cmxehc4daort6hp9h4cxu6q70',
        expect.objectContaining({
          email: 'bahadur.peninsula1@helloorbit.com',
        }),
      );
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['users'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['employees'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['employee'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['central-employees'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['attendance'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['profile'] });
  });
});
