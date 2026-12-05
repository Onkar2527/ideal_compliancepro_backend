import { IsInt, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class CreateTaskHeaderDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsOptional()
  @IsInt()
  parent_id?: number | null;

  @IsOptional()
  @IsInt()
  default_branch_id?: number | null;
}
