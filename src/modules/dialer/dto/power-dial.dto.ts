import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import type { PowerDispositionCode } from '../power-dial.store';

export const POWER_DISPOSITION_VALUES: PowerDispositionCode[] = [
  'INTERESTED',
  'CALLBACK',
  'RNR',
  'BUSY',
  'DOCS_PENDING',
  'NOT_INTERESTED',
  'WRONG_NUMBER',
];

export class PowerQueueQueryDto {
  @ApiPropertyOptional({
    enum: ['leads', 'followups'],
    default: 'leads',
  })
  @IsOptional()
  @IsIn(['leads', 'followups'])
  source?: 'leads' | 'followups';

  @ApiPropertyOptional({
    description: 'Filter lead status (NEW, CONTACTED, QUALIFIED, ALL)',
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({ description: 'Search by customer name or phone' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ default: 40 })
  @IsOptional()
  @Transform(({ value }) => (value !== undefined ? Number(value) : undefined))
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ClickToCallDto {
  @ApiProperty({ example: '9876543210' })
  @IsString()
  phone: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  leadMongoId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  leadId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  source?: string;
}

export class SubmitPowerDispositionDto {
  @ApiProperty({ example: '9876543210' })
  @IsString()
  phone: string;

  @ApiProperty({ enum: POWER_DISPOSITION_VALUES })
  @IsIn(POWER_DISPOSITION_VALUES)
  disposition: PowerDispositionCode;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  remarks?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  leadMongoId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  leadId?: string;

  @ApiPropertyOptional({ example: '2026-12-26' })
  @IsOptional()
  @IsString()
  followUpDate?: string;

  @ApiPropertyOptional({ example: '11:30 AM' })
  @IsOptional()
  @IsString()
  followUpTime?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  updateLeadStatus?: boolean;

  @ApiPropertyOptional({ default: 'POWER_DIALER' })
  @IsOptional()
  @IsString()
  source?: string;

  @ApiPropertyOptional({ default: 'TEL_LINK' })
  @IsOptional()
  @IsString()
  dialMode?: string;
}
