import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsOptional,
  IsString,
} from 'class-validator';

export class SendWhatsappDto {
  @ApiProperty({ example: '9876543210' })
  @IsString()
  phone: string;

  @ApiPropertyOptional({
    description: 'Custom message text (overrides templateKey if provided)',
  })
  @IsOptional()
  @IsString()
  message?: string;

  @ApiPropertyOptional({
    example: 'DOCS_PENDING',
    description: 'Template key: RNR | BUSY | DOCS_PENDING | CALLBACK | INTERESTED',
  })
  @IsOptional()
  @IsString()
  templateKey?: string;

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
  loanType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  triggerEvent?: string;
}

export class UpdateWhatsappRuleDto {
  @ApiProperty({ example: 'RNR' })
  @IsString()
  triggerKey: string;

  @ApiProperty()
  @IsBoolean()
  enabled: boolean;

  @ApiProperty()
  @IsString()
  templateText: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  sendTrackLoanLink?: boolean;
}

export class SimulateInboundWhatsappDto {
  @ApiProperty({ example: '9876543210' })
  @IsString()
  phone: string;

  @ApiProperty({ example: 'I have sent my PAN card and bank statement.' })
  @IsString()
  message: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  leadMongoId?: string;
}
