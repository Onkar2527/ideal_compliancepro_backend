import { Test, TestingModule } from '@nestjs/testing';
import { AuthoritiesController } from './authorities.controller';
import { AuthoritiesService } from './authorities.service';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { UpdateAuthorityDto } from './dto/update-authority.dto';

describe('AuthoritiesController & DTO Validation', () => {
  let controller: AuthoritiesController;
  let service: {
    create: jest.Mock;
    findAll: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    remove: jest.Mock;
  };

  beforeEach(async () => {
    service = {
      create: jest.fn(),
      findAll: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthoritiesController],
      providers: [
        {
          provide: AuthoritiesService,
          useValue: service,
        },
      ],
    }).compile();

    controller = module.get<AuthoritiesController>(AuthoritiesController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('update', () => {
    it('should forward update call with parsed id and dto', async () => {
      const dto = { name: 'RBI', source_url: null };
      service.update.mockResolvedValue({ id: 1, ...dto });

      const result = await controller.update('1', dto);
      expect(service.update).toHaveBeenCalledWith(1, dto);
      expect(result).toEqual({ id: 1, ...dto });
    });
  });

  describe('DTO Validation', () => {
    it('should validate valid update with source_url string', async () => {
      const dto = plainToInstance(UpdateAuthorityDto, {
        name: 'RBI',
        source_url: 'https://rbi.org.in',
      });
      const errors = await validate(dto);
      expect(errors.length).toBe(0);
    });

    it('should validate update with empty string source_url', async () => {
      const dto = plainToInstance(UpdateAuthorityDto, {
        name: 'RBI',
        source_url: '',
      });
      const errors = await validate(dto);
      expect(errors.length).toBe(0);
    });

    it('should validate update with null source_url', async () => {
      const dto = plainToInstance(UpdateAuthorityDto, {
        name: 'RBI',
        source_url: null,
      });
      const errors = await validate(dto);
      expect(errors.length).toBe(0);
    });

    it('should validate update with omitted source_url', async () => {
      const dto = plainToInstance(UpdateAuthorityDto, {
        name: 'RBI',
      });
      const errors = await validate(dto);
      expect(errors.length).toBe(0);
    });
  });
});
