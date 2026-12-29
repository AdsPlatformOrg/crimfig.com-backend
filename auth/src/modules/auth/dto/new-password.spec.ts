import { ValidationPipe } from '@nestjs/common';
import { ResetPasswordDto } from '../auth.service';
import { SignupDto } from './signup.dto';

jest.mock('../../../config/config', () => ({ config: { JWT: {}, EMAIL: {}, APP: {} } }));

// Same options as main.ts.
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
const messages = (error: any) => error.getResponse().message;

describe.each([
  ['sign-up', SignupDto, 'password', { email: 'owner@example.test' }],
  ['password reset', ResetPasswordDto, 'newPassword', { token: 'reset-token' }],
])('new password rules at %s', (_name, metatype, field, rest) => {
  const submit = (password: unknown) => pipe.transform({ ...rest, [field]: password }, { type: 'body', metatype });
  const short = 'Password must be at least 8 characters', long = 'Password must not exceed 128 characters',
    mix = 'Password must contain uppercase, lowercase, number, and special character';

  it.each([
    ['7 characters', 'Abcde1!', short],
    ['129 characters', 'Ab1!' + 'x'.repeat(125), long],
    ['no uppercase letter', 'abcdefg1!', mix],
    ['no lowercase letter', 'ABCDEFG1!', mix],
    ['no number', 'Abcdefgh!', mix],
    ['no special character', 'Abcdefgh1', mix],
  ])('refuses a password with %s', async (_case, password, message) => {
    await expect(submit(password).catch(messages)).resolves.toEqual([message]);
  });

  it.each([['empty', ''], ['missing', undefined]])('refuses an %s password', async (_case, password) => {
    await expect(submit(password)).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    ['8 characters', 'Abcdef1!'],
    ['128 characters', 'Ab1!' + 'x'.repeat(124)],
    ['an underscore as the special character', 'Abcdefg1_'],
    ['spaces kept exactly', ' Exact1! '],
  ])('accepts a password with %s', async (_case, password) => {
    await expect(submit(password)).resolves.toMatchObject({ [field]: password });
  });
});
