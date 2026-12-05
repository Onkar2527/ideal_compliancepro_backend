import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../../core/database/database.service';
import { CreateTaskHeaderDto } from './dto/create-task-header.dto';
import { UpdateTaskHeaderDto } from './dto/update-task-header.dto';

@Injectable()
export class TaskHeadersService {
  constructor(private readonly db: DatabaseService) {}

  async findAll() {
    const query = `
      SELECT * FROM task_header 
      ORDER BY COALESCE(parent_id, id) ASC, (parent_id IS NOT NULL) ASC, id ASC
    `;
    const result = await this.db.query(query);
    return result.rows;
  }

  async findOne(id: number) {
    const query = `SELECT * FROM task_header WHERE id = $1`;
    const result = await this.db.query(query, [id]);
    if (result.rowCount === 0) {
      throw new NotFoundException(`Task Header with ID ${id} not found`);
    }
    return result.rows[0];
  }

  async create(dto: CreateTaskHeaderDto) {
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException('Task header name is required');
    }

    const parentId = dto.parent_id ?? null;
    const defaultBranchId = dto.default_branch_id ?? null;

    const query = `
      INSERT INTO task_header (name, parent_id, default_branch_id)
      VALUES ($1, $2, $3)
      RETURNING *
    `;
    const result = await this.db.query(query, [name, parentId, defaultBranchId]);
    return result.rows[0];
  }

  async update(id: number, dto: UpdateTaskHeaderDto) {
    const existing = await this.findOne(id);

    const name = dto.name !== undefined ? dto.name.trim() : existing.name;
    if (!name) {
      throw new BadRequestException('Task header name is required');
    }

    const parentId = dto.parent_id !== undefined ? dto.parent_id : existing.parent_id;
    const defaultBranchId =
      dto.default_branch_id !== undefined ? dto.default_branch_id : existing.default_branch_id;

    if (parentId !== null && parentId === id) {
      throw new BadRequestException('A task header cannot be its own parent');
    }

    const query = `
      UPDATE task_header
      SET name = $1,
          parent_id = $2,
          default_branch_id = $3,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $4
      RETURNING *
    `;
    const result = await this.db.query(query, [name, parentId ?? null, defaultBranchId ?? null, id]);
    return result.rows[0];
  }

  async remove(id: number) {
    const query = `DELETE FROM task_header WHERE id = $1 RETURNING id`;
    const result = await this.db.query(query, [id]);
    if (result.rowCount === 0) {
      throw new NotFoundException(`Task Header with ID ${id} not found`);
    }
    return { success: true };
  }
}
