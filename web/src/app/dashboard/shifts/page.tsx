'use client';

import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useForm, useFieldArray } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Plus, Edit2, ToggleLeft, ToggleRight, Trash2, ArrowUp, ArrowDown } from 'lucide-react';
import toast from 'react-hot-toast';

import { apiClient } from '../../lib/axios';
import { ApiResponse } from '../../types/api';
import DataTable from '../../components/ui/DataTable';
import Pagination from '../../components/ui/Pagination';
import SearchBar from '../../components/ui/SearchBar';
import StatusChip from '../../components/ui/StatusChip';
import Modal from '../../components/ui/Modal';
import ConfirmationDialog from '../../components/ui/ConfirmationDialog';
import { FormInput } from '../../components/ui/FormControls';

export interface MandatoryPatrolConfig {
  id?: string;
  sequence?: number;
  requiredTime: string;
  windowBefore: number;
  windowAfter: number;
}

interface Shift {
  id: string;
  shiftCode: string;
  name: string;
  startTime: string;
  endTime: string;
  mandatoryPatrols?: MandatoryPatrolConfig[];
  mandatoryPatrol1Time?: string | null;
  mandatoryPatrol1WindowBefore?: number;
  mandatoryPatrol1WindowAfter?: number;
  mandatoryPatrol2Time?: string | null;
  mandatoryPatrol2WindowBefore?: number;
  mandatoryPatrol2WindowAfter?: number;
  description?: string | null;
  isActive: boolean;
  createdAt: string;
}

function normalizeTimeInputClient(timeStr?: string | null): string | null {
  if (timeStr === undefined || timeStr === null) return null;
  const trimmed = timeStr.trim();
  if (trimmed === '') return null;

  // Bare hour (0-23)
  const bareMatch = trimmed.match(/^(\d{1,2})$/);
  if (bareMatch) {
    const h = parseInt(bareMatch[1], 10);
    if (h >= 0 && h <= 23) return `${String(h).padStart(2, '0')}:00`;
    return null;
  }

  // 12-hour AM/PM
  const ampmMatch = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM|am|pm)$/i);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = ampmMatch[2] !== undefined ? parseInt(ampmMatch[2], 10) : 0;
    const period = ampmMatch[3].toUpperCase();
    if (h < 1 || h > 12 || m < 0 || m > 59) return null;
    if (period === 'AM') h = h === 12 ? 0 : h;
    else h = h === 12 ? 12 : h + 12;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  // Standard 24-hour HH:mm
  const standardMatch = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (standardMatch) {
    const h = parseInt(standardMatch[1], 10);
    const m = parseInt(standardMatch[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    return null;
  }

  return null;
}

function parseTimeToMinutesClient(timeStr?: string | null): number | null {
  const normalized = normalizeTimeInputClient(timeStr);
  if (!normalized) return null;
  const [h, m] = normalized.split(':').map((v) => parseInt(v, 10));
  return h * 60 + m;
}

function isTimeWithinShiftClient(
  targetTimeStr?: string | null,
  shiftStartTimeStr?: string | null,
  shiftEndTimeStr?: string | null,
): boolean {
  const targetMins = parseTimeToMinutesClient(targetTimeStr);
  const startMins = parseTimeToMinutesClient(shiftStartTimeStr);
  const endMins = parseTimeToMinutesClient(shiftEndTimeStr);

  if (targetMins === null || startMins === null || endMins === null) return false;
  if (startMins === endMins) return false;
  if (startMins < endMins) {
    return targetMins >= startMins && targetMins <= endMins;
  }
  // Overnight shift crossing midnight
  return targetMins >= startMins || targetMins <= endMins;
}

const mandatoryPatrolItemSchema = z.object({
  id: z.string().optional(),
  sequence: z.number().optional(),
  requiredTime: z
    .string()
    .min(1, 'Required time is required')
    .refine((val) => normalizeTimeInputClient(val) !== null, {
      message: 'Must be a valid time (e.g. 11:00, 18:00, or 11)',
    }),
  windowBefore: z.coerce.number().min(1, 'Min 1 min').max(120, 'Max 120 mins').default(15),
  windowAfter: z.coerce.number().min(1, 'Min 1 min').max(120, 'Max 120 mins').default(15),
});

const shiftSchema = z
  .object({
    name: z.string().min(2, 'Name must be at least 2 characters'),
    startTime: z.string().regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, 'Must be in HH:MM format'),
    endTime: z.string().regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, 'Must be in HH:MM format'),
    mandatoryPatrols: z.array(mandatoryPatrolItemSchema).default([]),
    description: z.string().optional(),
  })
  .refine((data) => data.startTime !== data.endTime, {
    message: 'Start time and end time cannot be the same',
    path: ['endTime'],
  })
  .superRefine((data, ctx) => {
    const seenTimes = new Set<string>();
    data.mandatoryPatrols.forEach((p, idx) => {
      const normalized = normalizeTimeInputClient(p.requiredTime);
      if (normalized) {
        if (seenTimes.has(normalized)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate time: ${normalized}`,
            path: ['mandatoryPatrols', idx, 'requiredTime'],
          });
        }
        seenTimes.add(normalized);

        if (data.startTime && data.endTime) {
          if (!isTimeWithinShiftClient(normalized, data.startTime, data.endTime)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Time ${normalized} is outside shift hours (${data.startTime} - ${data.endTime})`,
              path: ['mandatoryPatrols', idx, 'requiredTime'],
            });
          }
        }
      }
    });
  });

type ShiftValues = z.infer<typeof shiftSchema>;

export default function ShiftsPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');

  // Dialog / Modal state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingShift, setEditingShift] = useState<Shift | null>(null);

  const [confirmStatus, setConfirmStatus] = useState<{
    isOpen: boolean;
    shiftId: string;
    shiftName: string;
    targetStatus: boolean;
  }>({
    isOpen: false,
    shiftId: '',
    shiftName: '',
    targetStatus: false,
  });

  // Fetch Shifts
  const { data: shiftsRes, isLoading } = useQuery<ApiResponse<Shift[]>>({
    queryKey: ['shifts'],
    queryFn: () => apiClient.get('/shifts'),
  });

  const {
    register,
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<ShiftValues>({
    resolver: zodResolver(shiftSchema as any),
    defaultValues: {
      name: '',
      startTime: '',
      endTime: '',
      mandatoryPatrols: [],
      description: '',
    },
  });

  const { fields, append, remove, move } = useFieldArray({
    control,
    name: 'mandatoryPatrols',
  });

  // Create Shift mutation
  const createShiftMutation = useMutation({
    mutationFn: (values: any) => apiClient.post('/shifts', values),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['shifts'] });
      toast.success('Shift slot created successfully!');
      setIsModalOpen(false);
      reset();
    },
    onError: (err: any) => {
      toast.error(err.response?.data?.message || 'Failed to create shift.');
    },
  });

  // Update Shift mutation
  const updateShiftMutation = useMutation({
    mutationFn: ({ id, values }: { id: string; values: any }) =>
      apiClient.patch(`/shifts/${id}`, values),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['shifts'] });
      toast.success('Shift settings saved.');
      setIsModalOpen(false);
      setEditingShift(null);
      reset();
    },
    onError: (err: any) => {
      toast.error(err.response?.data?.message || 'Failed to update shift.');
    },
  });

  // Toggle Shift Status mutation
  const toggleStatusMutation = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
      apiClient.patch(`/shifts/${id}/${isActive ? 'activate' : 'deactivate'}`),
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({ queryKey: ['shifts'] });
      toast.success(`Shift successfully ${vars.isActive ? 'activated' : 'deactivated'}.`);
      setConfirmStatus((prev) => ({ ...prev, isOpen: false }));
    },
    onError: (err: any) => {
      toast.error(err.response?.data?.message || 'Failed to update shift status.');
      setConfirmStatus((prev) => ({ ...prev, isOpen: false }));
    },
  });

  const handleOpenAdd = () => {
    setEditingShift(null);
    reset({
      name: '',
      startTime: '',
      endTime: '',
      mandatoryPatrols: [],
      description: '',
    });
    setIsModalOpen(true);
  };

  const handleOpenEdit = (shift: Shift) => {
    setEditingShift(shift);

    let initialPatrols: any[] = [];
    if (shift.mandatoryPatrols && shift.mandatoryPatrols.length > 0) {
      initialPatrols = shift.mandatoryPatrols.map((p, idx) => ({
        id: p.id,
        sequence: p.sequence ?? idx + 1,
        requiredTime: p.requiredTime,
        windowBefore: p.windowBefore ?? 15,
        windowAfter: p.windowAfter ?? 15,
      }));
    } else {
      if (shift.mandatoryPatrol1Time) {
        initialPatrols.push({
          sequence: 1,
          requiredTime: shift.mandatoryPatrol1Time,
          windowBefore: shift.mandatoryPatrol1WindowBefore ?? 15,
          windowAfter: shift.mandatoryPatrol1WindowAfter ?? 15,
        });
      }
      if (shift.mandatoryPatrol2Time) {
        initialPatrols.push({
          sequence: 2,
          requiredTime: shift.mandatoryPatrol2Time,
          windowBefore: shift.mandatoryPatrol2WindowBefore ?? 15,
          windowAfter: shift.mandatoryPatrol2WindowAfter ?? 15,
        });
      }
    }

    reset({
      name: shift.name,
      startTime: shift.startTime,
      endTime: shift.endTime,
      mandatoryPatrols: initialPatrols,
      description: shift.description || '',
    });
    setIsModalOpen(true);
  };

  const onSubmit = (values: ShiftValues) => {
    const normalizedPatrols = values.mandatoryPatrols.map((p, idx) => ({
      ...p,
      sequence: idx + 1,
      requiredTime: normalizeTimeInputClient(p.requiredTime) || p.requiredTime,
      windowBefore: Number(p.windowBefore) || 15,
      windowAfter: Number(p.windowAfter) || 15,
    }));

    const payload = {
      ...values,
      mandatoryPatrols: normalizedPatrols,
      // Backward compatibility mirroring for legacy consumers
      mandatoryPatrol1Time: normalizedPatrols[0]?.requiredTime || null,
      mandatoryPatrol1WindowBefore: normalizedPatrols[0]?.windowBefore || 15,
      mandatoryPatrol1WindowAfter: normalizedPatrols[0]?.windowAfter || 15,
      mandatoryPatrol2Time: normalizedPatrols[1]?.requiredTime || null,
      mandatoryPatrol2WindowBefore: normalizedPatrols[1]?.windowBefore || 15,
      mandatoryPatrol2WindowAfter: normalizedPatrols[1]?.windowAfter || 15,
    };

    if (editingShift) {
      updateShiftMutation.mutate({ id: editingShift.id, values: payload });
    } else {
      createShiftMutation.mutate(payload);
    }
  };

  const handleConfirmStatusChange = () => {
    toggleStatusMutation.mutate({
      id: confirmStatus.shiftId,
      isActive: confirmStatus.targetStatus,
    });
  };

  // Local filtering & pagination
  let shifts = shiftsRes?.data || [];

  if (search) {
    const s = search.toLowerCase();
    shifts = shifts.filter(
      (c) => c.name.toLowerCase().includes(s) || c.shiftCode.toLowerCase().includes(s)
    );
  }

  if (statusFilter !== 'ALL') {
    const activeBool = statusFilter === 'ACTIVE';
    shifts = shifts.filter((c) => c.isActive === activeBool);
  }

  const limit = 10;
  const totalPages = Math.max(1, Math.ceil(shifts.length / limit));
  const safePage = Math.min(page, totalPages);
  const paginatedShifts = shifts.slice((safePage - 1) * limit, safePage * limit);

  const columns = [
    { key: 'shiftCode', label: 'Shift Code', sortable: true },
    { key: 'name', label: 'Shift Name', sortable: true },
    {
      key: 'timing',
      label: 'Operational Hours (HH:MM)',
      render: (row: Shift) => (
        <span style={{ fontWeight: 600, fontFamily: 'monospace' }}>
          {row.startTime} - {row.endTime}
        </span>
      ),
    },
    {
      key: 'mandatoryPatrols',
      label: 'Mandatory Patrols',
      render: (row: Shift) => {
        const patrols =
          row.mandatoryPatrols && row.mandatoryPatrols.length > 0
            ? row.mandatoryPatrols
            : [
                ...(row.mandatoryPatrol1Time ? [{ requiredTime: row.mandatoryPatrol1Time }] : []),
                ...(row.mandatoryPatrol2Time ? [{ requiredTime: row.mandatoryPatrol2Time }] : []),
              ];

        if (patrols.length === 0) {
          return <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>None</span>;
        }

        return (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span
              style={{
                background: 'rgba(59, 130, 246, 0.12)',
                color: 'var(--primary)',
                fontWeight: 700,
                fontSize: '0.75rem',
                padding: '2px 8px',
                borderRadius: '12px',
              }}
            >
              {patrols.length} {patrols.length === 1 ? 'Patrol' : 'Patrols'}
            </span>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontFamily: 'monospace' }}>
              ({patrols.map((p) => p.requiredTime).join(', ')})
            </span>
          </div>
        );
      },
    },
    { key: 'description', label: 'Description / Handover Rules' },
    {
      key: 'isActive',
      label: 'Status',
      render: (row: Shift) => <StatusChip status={row.isActive} />,
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (row: Shift) => (
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            onClick={() => handleOpenEdit(row)}
            className="btn btn-secondary"
            style={{ padding: '6px 10px', fontSize: '0.8rem', gap: '4px' }}
          >
            <Edit2 size={14} />
            <span>Edit</span>
          </button>
          <button
            onClick={() =>
              setConfirmStatus({
                isOpen: true,
                shiftId: row.id,
                shiftName: row.name,
                targetStatus: !row.isActive,
              })
            }
            className="btn btn-secondary"
            style={{
              padding: '6px 10px',
              fontSize: '0.8rem',
              gap: '4px',
              color: row.isActive ? 'var(--danger)' : 'var(--success)',
            }}
          >
            {row.isActive ? <ToggleLeft size={16} /> : <ToggleRight size={16} />}
            <span>{row.isActive ? 'Deactivate' : 'Activate'}</span>
          </button>
        </div>
      ),
    },
  ];

  return (
    <div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: '24px',
        }}
      >
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', width: '100%', maxWidth: '640px' }}>
          <SearchBar
            value={search}
            onChange={(val) => {
              setSearch(val);
              setPage(1);
            }}
            placeholder="Search shifts by name or code..."
          />

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="form-input"
            style={{ maxWidth: '180px' }}
          >
            <option value="ALL">All Statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="INACTIVE">Inactive</option>
          </select>
        </div>

        <button onClick={handleOpenAdd} className="btn btn-primary" style={{ gap: '8px' }}>
          <Plus size={16} />
          <span>Add Shift Slot</span>
        </button>
      </div>

      <DataTable
        columns={columns}
        data={paginatedShifts}
        isLoading={isLoading}
        emptyMessage="No shifts found."
      />

      <Pagination
        currentPage={safePage}
        totalPages={totalPages}
        onPageChange={(p) => setPage(p)}
      />

      {/* CREATE / EDIT SHIFT MODAL */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title={editingShift ? 'Modify Shift Operational Hours' : 'Configure Shift Slot'}
      >
        <form onSubmit={handleSubmit(onSubmit)} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <FormInput
            label="Shift Name"
            placeholder="e.g. Morning Patrol Shift"
            error={errors.name?.message}
            {...register('name')}
          />

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
            <FormInput
              label="Start Time (HH:MM)"
              placeholder="e.g. 08:00"
              error={errors.startTime?.message}
              {...register('startTime')}
            />

            <FormInput
              label="End Time (HH:MM)"
              placeholder="e.g. 16:00"
              error={errors.endTime?.message}
              {...register('endTime')}
            />
          </div>

          {/* DYNAMIC MANDATORY PATROL SCHEDULE SECTION */}
          <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '16px', marginTop: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h4 style={{ fontSize: '0.9rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '6px' }}>
                ⏱️ Mandatory Patrol Schedule ({fields.length} {fields.length === 1 ? 'Patrol' : 'Patrols'})
              </h4>
              <button
                type="button"
                onClick={() => append({ requiredTime: '', windowBefore: 15, windowAfter: 15 })}
                className="btn btn-secondary"
                style={{ padding: '4px 10px', fontSize: '0.8rem', gap: '4px' }}
              >
                <Plus size={14} />
                <span>Add Mandatory Patrol</span>
              </button>
            </div>

            {errors.mandatoryPatrols?.root?.message && (
              <p style={{ color: 'var(--danger)', fontSize: '0.8rem', marginBottom: '8px' }}>
                {errors.mandatoryPatrols.root.message}
              </p>
            )}

            {fields.length === 0 && (
              <p
                style={{
                  fontSize: '0.8rem',
                  color: 'var(--text-muted)',
                  background: 'var(--bg-tertiary)',
                  padding: '10px 12px',
                  borderRadius: '6px',
                  border: '1px dashed var(--border-color)',
                  margin: 0,
                }}
              >
                No mandatory patrols configured (optional). Click &quot;+ Add Mandatory Patrol&quot; to add one.
              </p>
            )}

            {fields.map((field, index) => {
              const patrolError = errors.mandatoryPatrols?.[index];
              return (
                <div
                  key={field.id}
                  style={{
                    background: 'var(--bg-tertiary)',
                    padding: '12px',
                    borderRadius: '8px',
                    marginBottom: '10px',
                    border: '1px solid var(--border-color)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                    <p style={{ fontWeight: 700, fontSize: '0.8rem', color: 'var(--primary)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Mandatory Patrol {index + 1}
                    </p>
                    <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                      {index > 0 && (
                        <button
                          type="button"
                          onClick={() => move(index, index - 1)}
                          className="btn btn-secondary"
                          style={{ padding: '2px 6px', fontSize: '0.75rem' }}
                          title="Move up"
                        >
                          <ArrowUp size={12} />
                        </button>
                      )}
                      {index < fields.length - 1 && (
                        <button
                          type="button"
                          onClick={() => move(index, index + 1)}
                          className="btn btn-secondary"
                          style={{ padding: '2px 6px', fontSize: '0.75rem' }}
                          title="Move down"
                        >
                          <ArrowDown size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => remove(index)}
                        className="btn btn-secondary"
                        style={{ padding: '2px 6px', fontSize: '0.75rem', color: 'var(--danger)' }}
                        title="Remove patrol"
                        aria-label={`Remove mandatory patrol ${index + 1}`}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 1fr', gap: '8px' }}>
                    <FormInput
                      label="Required Time"
                      placeholder="e.g. 11:00 or 11"
                      error={patrolError?.requiredTime?.message}
                      {...register(`mandatoryPatrols.${index}.requiredTime` as const)}
                    />
                    <FormInput
                      label="Window Before (Mins)"
                      type="number"
                      placeholder="15"
                      error={patrolError?.windowBefore?.message}
                      {...register(`mandatoryPatrols.${index}.windowBefore` as const)}
                    />
                    <FormInput
                      label="Window After (Mins)"
                      type="number"
                      placeholder="15"
                      error={patrolError?.windowAfter?.message}
                      {...register(`mandatoryPatrols.${index}.windowAfter` as const)}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div>
            <label className="form-label">Shift Handover & Operations Instructions</label>
            <textarea
              className="form-input"
              style={{ minHeight: '80px', resize: 'vertical' }}
              placeholder="Post specific instructions, uniform expectations, keys handover, etc."
              {...register('description')}
            />
            {errors.description?.message && (
              <p style={{ color: 'var(--danger)', fontSize: '0.8rem', marginTop: '4px' }}>
                {errors.description.message}
              </p>
            )}
          </div>

          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', marginTop: '16px' }}
            disabled={createShiftMutation.isPending || updateShiftMutation.isPending}
          >
            {createShiftMutation.isPending || updateShiftMutation.isPending
              ? 'Saving shifts...'
              : editingShift
              ? 'Save Shift'
              : 'Add Shift'}
          </button>
        </form>
      </Modal>

      {/* CONFIRM STATUS TOGGLE */}
      <ConfirmationDialog
        isOpen={confirmStatus.isOpen}
        onClose={() => setConfirmStatus((prev) => ({ ...prev, isOpen: false }))}
        onConfirm={handleConfirmStatusChange}
        title={confirmStatus.targetStatus ? 'Activate Shift Slot' : 'Deactivate Shift Slot'}
        description={`Are you sure you want to ${
          confirmStatus.targetStatus ? 'activate' : 'deactivate'
        } shift "${confirmStatus.shiftName}"?`}
        confirmText={confirmStatus.targetStatus ? 'Activate' : 'Deactivate'}
        isDanger={!confirmStatus.targetStatus}
        isLoading={toggleStatusMutation.isPending}
      />
    </div>
  );
}
