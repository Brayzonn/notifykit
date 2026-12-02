import { plainToInstance } from 'class-transformer';
import { DURATION_PATTERN } from '@/common/utils/duration.util';
import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MinLength,
  ValidateIf,
  validateSync,
} from 'class-validator';

const MIN_SECRET_LENGTH = 16;

class EnvironmentVariables {
  @IsOptional()
  @IsIn(['development', 'production', 'test'])
  NODE_ENV?: string;

  @IsString()
  @MinLength(MIN_SECRET_LENGTH, {
    message: `JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
  })
  JWT_SECRET!: string;

  @IsString()
  @MinLength(MIN_SECRET_LENGTH, {
    message: `JWT_REFRESH_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
  })
  JWT_REFRESH_SECRET!: string;

  @IsString({ message: 'JWT_EXPIRES_IN is required' })
  @Matches(DURATION_PATTERN, {
    message:
      'JWT_EXPIRES_IN must be a whole number followed by s, m, h or d (e.g. 15m)',
  })
  JWT_EXPIRES_IN!: string;

  @IsOptional()
  @Matches(DURATION_PATTERN, {
    message:
      'JWT_REFRESH_EXPIRES_IN must be a whole number followed by s, m, h or d (e.g. 7d)',
  })
  JWT_REFRESH_EXPIRES_IN?: string;

  @Matches(/^[a-fA-F0-9]{64}$/, {
    message: 'ENCRYPTION_KEY must be a 64-character hex string',
  })
  ENCRYPTION_KEY!: string;

  @IsString()
  @MinLength(MIN_SECRET_LENGTH, {
    message: `COOKIE_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
  })
  COOKIE_SECRET!: string;

  @IsString()
  @MinLength(1, { message: 'DATABASE_URL is required' })
  DATABASE_URL!: string;

  @ValidateIf((env: EnvironmentVariables) => !!env.ADMIN_EMAIL)
  @IsEmail({}, { message: 'ADMIN_EMAIL must be a valid email address' })
  ADMIN_EMAIL?: string;
}

export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const candidate = plainToInstance(EnvironmentVariables, config);

  const errors = validateSync(candidate, {
    skipMissingProperties: false,
    forbidUnknownValues: false,
  });

  if (errors.length > 0) {
    const details = errors
      .map((error) => Object.values(error.constraints ?? {}).join(', '))
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return config;
}
