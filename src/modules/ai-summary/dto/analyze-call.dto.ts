import {
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  ArrayMaxSize,
} from 'class-validator';

export class AnalyzeCallDto {
  @IsString()
  logId: string;

  @IsString()
  recordingPath: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  customerName?: string;

  @IsOptional()
  @IsString()
  agentName?: string;

  @IsOptional()
  @IsString()
  duration?: string;

  @IsOptional()
  @IsString()
  disposition?: string;

  @IsOptional()
  @IsString()
  subDisposition?: string;

  @IsOptional()
  @IsBoolean()
  forceRefresh?: boolean;
}

export class BatchCallInsightsDto {
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(200)
  logIds: string[];
}
