import { Controller, Get, Post, Put, Delete, Body, Param } from '@nestjs/common';
import { TaskHeadersService } from './task-headers.service';
import { CreateTaskHeaderDto } from './dto/create-task-header.dto';
import { UpdateTaskHeaderDto } from './dto/update-task-header.dto';

@Controller('task-headers')
export class TaskHeadersController {
  constructor(private readonly taskHeadersService: TaskHeadersService) { }

  @Get()
  findAll() {
    return this.taskHeadersService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.taskHeadersService.findOne(+id);
  }

  @Post()
  create(@Body() createTaskHeaderDto: CreateTaskHeaderDto) {
    return this.taskHeadersService.create(createTaskHeaderDto);
  }

  @Put(':id')
  update(@Param('id') id: string, @Body() updateTaskHeaderDto: UpdateTaskHeaderDto) {
    return this.taskHeadersService.update(+id, updateTaskHeaderDto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.taskHeadersService.remove(+id);
  }
}
