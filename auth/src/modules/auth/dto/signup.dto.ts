import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsString, MaxLength, IsOptional, IsIn } from 'class-validator';
import { SUPPORTED_LOCALES } from '../../../../../shared/src/config/supported-locales';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNewPassword } from './new-password.decorator';

export class SignupDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsEmail({}, { message: 'Please provide a valid email address' })
  email!: string;

  @ApiProperty({ example: 'SecurePass123!' })
  @IsNewPassword()
  password!: string;

  @ApiPropertyOptional({ example: '+2348012345678' })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional({ example: 'en', default: 'en' })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  @IsIn(SUPPORTED_LOCALES)
  preferredLocale?: string;

  /** Yes or no to CrimFig news. Reads the value as sent, so text such as "false" is refused and never becomes yes. */
  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @Transform(({ obj }) => obj.emailNews)
  @IsBoolean()
  emailNews?: boolean;
}
