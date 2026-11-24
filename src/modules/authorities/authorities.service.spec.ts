import { Test, TestingModule } from '@nestjs/testing';
import { AuthoritiesService } from './authorities.service';
import { DatabaseService } from '../../core/database/database.service';

describe('AuthoritiesService', () => {
  let service: AuthoritiesService;
  let dbService: { query: jest.Mock };

  beforeEach(async () => {
    dbService = {
      query: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthoritiesService,
        {
          provide: DatabaseService,
          useValue: dbService,
        },
      ],
    }).compile();

    service = module.get<AuthoritiesService>(AuthoritiesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('should insert authority with valid source_url', async () => {
      const mockResult = { id: 1, name: 'RBI', source_url: 'https://rbi.org.in' };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.create({
        name: 'RBI',
        source_url: 'https://rbi.org.in',
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO authority (name, source_url)'),
        ['RBI', 'https://rbi.org.in'],
      );
      expect(result).toEqual(mockResult);
    });

    it('should insert authority with null source_url when empty or omitted', async () => {
      const mockResult = { id: 2, name: 'SEBI', source_url: null };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.create({
        name: 'SEBI',
        source_url: '',
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO authority (name, source_url)'),
        ['SEBI', null],
      );
      expect(result).toEqual(mockResult);
    });
  });

  describe('update', () => {
    it('should update authority with a new valid URL', async () => {
      const mockResult = { id: 1, name: 'RBI', source_url: 'https://rbi.org.in' };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.update(1, {
        name: 'RBI',
        source_url: 'https://rbi.org.in',
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE authority\s+SET name = \$1, source_url = \$2\s+WHERE id = \$3/),
        ['RBI', 'https://rbi.org.in', 1],
      );
      expect(result).toEqual(mockResult);
    });

    it('should CLEAR source_url to null when passed an empty string ("")', async () => {
      const mockResult = { id: 1, name: 'RBI', source_url: null };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.update(1, {
        name: 'RBI',
        source_url: '',
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE authority\s+SET name = \$1, source_url = \$2\s+WHERE id = \$3/),
        ['RBI', null, 1],
      );
      expect(result).toEqual(mockResult);
    });

    it('should CLEAR source_url to null when passed whitespace string ("   ")', async () => {
      const mockResult = { id: 1, name: 'RBI', source_url: null };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.update(1, {
        name: 'RBI',
        source_url: '   ',
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE authority\s+SET name = \$1, source_url = \$2\s+WHERE id = \$3/),
        ['RBI', null, 1],
      );
      expect(result).toEqual(mockResult);
    });

    it('should CLEAR source_url to null when passed null', async () => {
      const mockResult = { id: 1, name: 'RBI', source_url: null };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.update(1, {
        name: 'RBI',
        source_url: null,
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE authority\s+SET name = \$1, source_url = \$2\s+WHERE id = \$3/),
        ['RBI', null, 1],
      );
      expect(result).toEqual(mockResult);
    });

    it('should NOT update source_url column when source_url is omitted/undefined', async () => {
      const mockResult = { id: 1, name: 'RBI Updated', source_url: 'https://rbi.org.in' };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.update(1, {
        name: 'RBI Updated',
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE authority\s+SET name = \$1\s+WHERE id = \$2/),
        ['RBI Updated', 1],
      );
      expect(result).toEqual(mockResult);
    });

    it('should NOT update name column when name is omitted/undefined', async () => {
      const mockResult = { id: 1, name: 'RBI', source_url: 'https://new-url.org' };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.update(1, {
        source_url: 'https://new-url.org',
      });

      expect(dbService.query).toHaveBeenCalledWith(
        expect.stringMatching(/UPDATE authority\s+SET source_url = \$1\s+WHERE id = \$2/),
        ['https://new-url.org', 1],
      );
      expect(result).toEqual(mockResult);
    });

    it('should return existing record when no fields are provided in update', async () => {
      const mockResult = { id: 1, name: 'RBI', source_url: 'https://rbi.org.in' };
      dbService.query.mockResolvedValue({ rows: [mockResult] });

      const result = await service.update(1, {});

      expect(dbService.query).toHaveBeenCalledWith(
        'SELECT * FROM authority WHERE id = $1',
        [1],
      );
      expect(result).toEqual(mockResult);
    });
  });

  describe('findAll', () => {
    it('should return all authorities', async () => {
      const mockList = [
        { id: 1, name: 'RBI', source_url: 'https://rbi.org.in' },
        { id: 2, name: 'SEBI', source_url: null },
      ];
      dbService.query.mockResolvedValue({ rows: mockList });

      const result = await service.findAll();
      expect(dbService.query).toHaveBeenCalledWith('SELECT * FROM authority ORDER BY id ASC');
      expect(result).toEqual(mockList);
    });
  });

  describe('remove', () => {
    it('should delete authority by id', async () => {
      dbService.query.mockResolvedValue({ rowCount: 1 });

      const result = await service.remove(1);
      expect(dbService.query).toHaveBeenCalledWith('DELETE FROM authority WHERE id = $1', [1]);
      expect(result).toEqual({ deleted: true });
    });
  });
});
