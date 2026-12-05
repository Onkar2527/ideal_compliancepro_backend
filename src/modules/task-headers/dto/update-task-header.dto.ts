import { PartialType } from '@nestjs/mapped-types';
import { CreateTaskHeaderDto } from './create-task-header.dto';

export class UpdateTaskHeaderDto extends PartialType(CreateTaskHeaderDto) {}
