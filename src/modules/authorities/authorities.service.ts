import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../core/database/database.service';
import { CreateAuthorityDto } from './dto/create-authority.dto';
import { UpdateAuthorityDto } from './dto/update-authority.dto';

@Injectable()
export class AuthoritiesService {
  constructor(private readonly db: DatabaseService) {}

  async create(createAuthorityDto: CreateAuthorityDto) {
    const query = `
      INSERT INTO authority (name, source_url)
      VALUES ($1, $2)
      RETURNING *
    `;
    const result = await this.db.query(query, [
      createAuthorityDto.name,
      createAuthorityDto.source_url || null,
    ]);
    return result.rows[0];
  }

  async findAll() {
    const result = await this.db.query(`SELECT * FROM authority ORDER BY id ASC`);
    return result.rows;
  }

  async findOne(id: number) {
    const result = await this.db.query(`SELECT * FROM authority WHERE id = $1`, [id]);
    return result.rows[0];
  }

  async update(id: number, updateAuthorityDto: UpdateAuthorityDto) {
    const fields: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (updateAuthorityDto.name !== undefined) {
      fields.push(`name = $${paramIndex}`);
      values.push(updateAuthorityDto.name);
      paramIndex++;
    }

    if (updateAuthorityDto.source_url !== undefined) {
      const url = typeof updateAuthorityDto.source_url === 'string'
        ? updateAuthorityDto.source_url.trim()
        : updateAuthorityDto.source_url;
      fields.push(`source_url = $${paramIndex}`);
      values.push(url ? url : null);
      paramIndex++;
    }

    if (fields.length === 0) {
      return this.findOne(id);
    }

    values.push(id);
    const query = `
      UPDATE authority
      SET ${fields.join(', ')}
      WHERE id = $${paramIndex}
      RETURNING *
    `;
    const result = await this.db.query(query, values);
    return result.rows[0];
  }

  async remove(id: number) {
    await this.db.query(`DELETE FROM authority WHERE id = $1`, [id]);
    return { deleted: true };
  }
}
