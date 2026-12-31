import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ShiftsPage from '../src/app/dashboard/shifts/page';
import { apiClient } from '../src/app/lib/axios';

jest.mock('../src/app/lib/axios', () => ({
  apiClient: {
    get: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
  },
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { error: jest.fn(), success: jest.fn() },
}));

describe('ShiftsPage — Optional Mandatory Patrols', () => {
  const existingShiftWithPatrols = {
    id: 'shift-1',
    shiftCode: 'SH-001',
    name: 'Day Security',
    startTime: '08:00',
    endTime: '20:00',
    mandatoryPatrols: [
      { id: 'mpc-1', sequence: 1, requiredTime: '11:00', windowBefore: 15, windowAfter: 15 },
      { id: 'mpc-2', sequence: 2, requiredTime: '16:00', windowBefore: 15, windowAfter: 15 },
    ],
    description: 'Standard day shift',
    isActive: true,
    createdAt: '2026-12-01T00:00:00.000Z',
  };

  const renderPage = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <ShiftsPage />
      </QueryClientProvider>,
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (apiClient.get as jest.Mock).mockResolvedValue({ data: [existingShiftWithPatrols] });
    (apiClient.post as jest.Mock).mockResolvedValue({ data: { id: 'shift-new' } });
    (apiClient.patch as jest.Mock).mockResolvedValue({ data: { id: 'shift-1' } });
  });

  it('initializes Create Shift with 0 mandatory patrols and submits cleanly without any', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Add Shift Slot/i }));

    expect(screen.getByText(/Mandatory Patrol Schedule \(0 Patrols\)/i)).toBeTruthy();
    expect(screen.queryByText('Mandatory Patrol 1')).toBeNull();
    expect(screen.queryByText(/Required time is required/i)).toBeNull();

    fireEvent.change(screen.getByPlaceholderText('e.g. Morning Patrol Shift'), { target: { value: 'Flexible Shift' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 08:00'), { target: { value: '08:00' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 16:00'), { target: { value: '16:00' } });

    fireEvent.click(screen.getByRole('button', { name: 'Add Shift' }));

    await waitFor(() => {
      expect(apiClient.post).toHaveBeenCalledWith(
        '/shifts',
        expect.objectContaining({
          name: 'Flexible Shift',
          startTime: '08:00',
          endTime: '16:00',
          mandatoryPatrols: [],
          mandatoryPatrol1Time: null,
          mandatoryPatrol2Time: null,
        }),
      );
    });
  });

  it('validates added patrol entries and allows removing the last patrol back to zero', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Add Shift Slot/i }));

    fireEvent.change(screen.getByPlaceholderText('e.g. Morning Patrol Shift'), { target: { value: 'Night Shift' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 08:00'), { target: { value: '20:00' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 16:00'), { target: { value: '08:00' } });

    // Add 1 patrol without time -> blocked by validation
    fireEvent.click(screen.getByRole('button', { name: /Add Mandatory Patrol/i }));
    expect(screen.getByText(/Mandatory Patrol Schedule \(1 Patrol\)/i)).toBeTruthy();
    expect(screen.getByText('Mandatory Patrol 1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add Shift' }));
    await waitFor(() => {
      expect(screen.getByText('Required time is required')).toBeTruthy();
    });
    expect(apiClient.post).not.toHaveBeenCalled();

    // Remove the only added patrol -> valid again with 0 patrols
    fireEvent.click(screen.getByLabelText('Remove mandatory patrol 1'));
    expect(screen.getByText(/Mandatory Patrol Schedule \(0 Patrols\)/i)).toBeTruthy();
    expect(screen.queryByText('Mandatory Patrol 1')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Add Shift' }));
    await waitFor(() => {
      expect(apiClient.post).toHaveBeenCalledWith(
        '/shifts',
        expect.objectContaining({
          name: 'Night Shift',
          mandatoryPatrols: [],
        }),
      );
    });
  });

  it('preserves schedules when editing an existing shift and allows removing all of them', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Day Security')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }));
    expect(screen.getByText(/Mandatory Patrol Schedule \(2 Patrols\)/i)).toBeTruthy();
    expect(screen.getByDisplayValue('11:00')).toBeTruthy();
    expect(screen.getByDisplayValue('16:00')).toBeTruthy();

    // Remove both schedules
    fireEvent.click(screen.getByLabelText('Remove mandatory patrol 1'));
    expect(screen.getByText(/Mandatory Patrol Schedule \(1 Patrol\)/i)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Remove mandatory patrol 1'));
    expect(screen.getByText(/Mandatory Patrol Schedule \(0 Patrols\)/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save Shift' }));
    await waitFor(() => {
      expect(apiClient.patch).toHaveBeenCalledWith(
        '/shifts/shift-1',
        expect.objectContaining({
          mandatoryPatrols: [],
          mandatoryPatrol1Time: null,
          mandatoryPatrol2Time: null,
        }),
      );
    });
  });
});
