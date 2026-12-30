import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsString, IsArray, IsOptional, IsObject } from 'class-validator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';

import { TeamsService } from './teams.service';
import { CreateTeamDto } from './dto/create-team.dto';
import { UpdateTeamDto } from './dto/update-team.dto';
import { AddMemberDto } from './dto/add-member.dto';

export class SyncMembersDto {
  @IsString()
  managerId: string;

  @IsOptional()
  @IsArray()
  teamLeaderIds?: string[];

  @IsOptional()
  @IsArray()
  managerMemberIds?: string[];

  @IsOptional()
  @IsObject()
  tlMembers?: Record<string, string[]>;
}

@ApiTags('Teams')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('teams')
export class TeamsController {
  constructor(private readonly teamsService: TeamsService) {}

  @Post()
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @ApiOperation({ summary: 'Create Team' })
  @ApiResponse({
    status: 201,
    description: 'Team created successfully',
  })
  create(@Body() createTeamDto: CreateTeamDto) {
    return this.teamsService.create(createTeamDto);
  }

  @Get()
  @ApiOperation({ summary: 'Get All Teams' })
  @ApiResponse({
    status: 200,
    description: 'Teams fetched successfully',
  })
  findAll(@Query('userId') userId?: string) {
    return this.teamsService.findAll(userId);
  }

  @Get('hierarchy/:id')
  @ApiOperation({
    summary: 'Get Team Hierarchy',
  })
  getHierarchy(@Param('id') id: string, @Query('userId') userId?: string) {
    return this.teamsService.getHierarchy(id, userId);
  }

  @Post(':id/members')
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  addMember(@Param('id') id: string, @Body() addMemberDto: AddMemberDto) {
    return this.teamsService.addMember(id, addMemberDto);
  }

  @Post(':id/members/sync')
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  syncMembers(@Param('id') id: string, @Body() syncDto: SyncMembersDto) {
    return this.teamsService.syncMembers(id, syncDto as any);
  }

  @Patch(':id')
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  update(@Param('id') id: string, @Body() updateTeamDto: UpdateTeamDto) {
    return this.teamsService.update(id, updateTeamDto);
  }

  @Delete(':id')
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  remove(@Param('id') id: string) {
    return this.teamsService.remove(id);
  }
}
