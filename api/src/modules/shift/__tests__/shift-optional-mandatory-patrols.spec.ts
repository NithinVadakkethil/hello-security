import { createShiftSchema, updateShiftSchema } from '../shift.schema';

describe('Shift schema optional mandatory patrols', () => {
  it('accepts createShiftSchema with empty mandatoryPatrols array', () => {
    const parsed = createShiftSchema.parse({
      name: 'Flexible Shift',
      startTime: '08:00',
      endTime: '16:00',
      mandatoryPatrols: [],
    });
    expect(parsed.mandatoryPatrols).toEqual([]);
  });

  it('accepts createShiftSchema with omitted mandatoryPatrols', () => {
    const parsed = createShiftSchema.parse({
      name: 'No Patrol Shift',
      startTime: '09:00',
      endTime: '17:00',
    });
    expect(parsed.mandatoryPatrols).toBeUndefined();
  });

  it('accepts updateShiftSchema with empty mandatoryPatrols array', () => {
    const parsed = updateShiftSchema.parse({
      mandatoryPatrols: [],
    });
    expect(parsed.mandatoryPatrols).toEqual([]);
  });

  it('rejects invalid time inside an explicitly added mandatory patrol entry', () => {
    expect(() =>
      createShiftSchema.parse({
        name: 'Bad Time Shift',
        startTime: '08:00',
        endTime: '16:00',
        mandatoryPatrols: [{ requiredTime: '99:99', windowBefore: 15, windowAfter: 15 }],
      }),
    ).toThrow();
  });
});
