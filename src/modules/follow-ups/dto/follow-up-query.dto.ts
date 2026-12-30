import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { FollowUpPriority, FollowUpStatus } from '../schemas/follow-up.schema';

export class FollowUpQueryDto {
  @ApiPropertyOptional({
    default: 1,
  })
  @IsOptional()
  @Transform(({ value }) => (value !== undefined && value !== '' ? Number(value) : 1))
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({
    default: 100,
  })
  @IsOptional()
  @Transform(({ value }) => (value !== undefined && value !== '' ? Number(value) : 100))
  @IsInt()
  @Min(1)
  limit?: number = 100;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({
    enum: FollowUpStatus,
  })
  @IsOptional()
  @IsEnum(FollowUpStatus)
  status?: FollowUpStatus;

  @ApiPropertyOptional({
    enum: FollowUpPriority,
  })
  @IsOptional()
  @IsEnum(FollowUpPriority)
  priority?: FollowUpPriority;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  assignedTo?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsMongoId()
  leadId?: string;

  @ApiPropertyOptional({
    default: 'followUpDate',
  })
  @IsOptional()
  @IsString()
  sortBy?: string = 'followUpDate';

  @ApiPropertyOptional({
    default: 'asc',
  })
  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc' = 'asc';

  @ApiPropertyOptional({
    description: 'Source filter: ALL, CRM, NOTION, POWER_DIALER, DIALER_CDR',
  })
  @IsOptional()
  @IsString()
  source?: string;
}
