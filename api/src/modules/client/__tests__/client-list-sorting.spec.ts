import { clientRepository } from '../client.repository';
import { prisma } from '../../../database/prisma';

jest.mock('../../../database/prisma', () => ({
  prisma: {
    client: {
      findMany: jest.fn(),
    },
  },
}));

describe('ClientRepository.list ordering', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.client.findMany as jest.Mock).mockResolvedValue([]);
  });

  it('orders active clients first and newest-first within each group before pagination', async () => {
    await clientRepository.list(10, 10, 'kaizen');

    expect(prisma.client.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { companyName: { contains: 'kaizen', mode: 'insensitive' } },
          { email: { contains: 'kaizen', mode: 'insensitive' } },
        ],
      },
      skip: 10,
      take: 10,
      orderBy: [
        { isActive: 'desc' },
        { createdAt: 'desc' },
      ],
    });
  });
});
